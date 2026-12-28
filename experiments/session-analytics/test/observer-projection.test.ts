import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  hydrateStoredCapture,
  projectObserver,
  projectObserverIncremental,
  type IStoredCapture,
  type IStoredEventRow,
  type IStoredSessionRow,
} from '../src/observer-projection.ts';

const T0 = 1_792_000_000_000;
const USER_FOLDER = '00000000-0000-4000-8000-000000000001';
const OTHER_FOLDER = '11111111-1111-4111-8111-111111111111';
const SESSION = '20250101T120000Z-a1b2';
const TRACK = 'spotify:episode:AAAAAAAAAAAAAAAAAAAAAA';

const iso = (ms: number): string => new Date(ms).toISOString();

function headerObject(sessionId: string, startedAtMs: number): Record<string, unknown> {
  return {
    kind: 'session_header',
    schema: 'spotify.playback-event',
    schema_version: 1,
    session_id: sessionId,
    started_at: iso(startedAtMs),
    started_at_ms: startedAtMs,
    zone_id: 'UTC',
    app: { version_name: '0.2.3', version_code: 6 },
    device: { manufacturer: 'Test', model: 'Fixture', android_release: '16', sdk_int: 36 },
    spotify: { version_name: '9.2.2.2593', version_code: 148653799 },
    assumptions: { track_duration_unit: 'ms', playback_position_unit: 'ms' },
  };
}

function headerLine(sessionId: string, startedAtMs: number): string {
  return JSON.stringify(headerObject(sessionId, startedAtMs));
}

interface EventOpts {
  type?: string;
  receivedAtMs: number;
  postedAtMs?: number;
  track?: Record<string, unknown>;
  playback?: Record<string, unknown>;
  raw?: Record<string, string>;
}

function eventObject(sessionId: string, seq: number, opts: EventOpts): Record<string, unknown> {
  const { type = 'playback_state_changed', receivedAtMs, postedAtMs, track, playback, raw } = opts;
  return {
    kind: 'playback_event',
    schema: 'spotify.playback-event',
    schema_version: 1,
    session_id: sessionId,
    seq,
    type,
    received_at: iso(receivedAtMs),
    received_at_ms: receivedAtMs,
    ...(postedAtMs !== undefined
      ? { posted_at_ms: postedAtMs, delivery_latency_ms: receivedAtMs - postedAtMs }
      : {}),
    ...(track ? { track } : {}),
    ...(playback ? { playback } : {}),
    ...(raw ? { raw } : {}),
  };
}

function eventLine(sessionId: string, seq: number, opts: EventOpts): string {
  return JSON.stringify(eventObject(sessionId, seq, opts));
}

function endLine(sessionId: string, endedAtMs: number, eventCount: number): string {
  return JSON.stringify({
    kind: 'session_end',
    schema: 'spotify.playback-event',
    schema_version: 1,
    session_id: sessionId,
    ended_at: iso(endedAtMs),
    ended_at_ms: endedAtMs,
    event_count: eventCount,
    reason: 'user_clear',
  });
}

function capture(sessionId: string, lines: string[], folder = USER_FOLDER): { path: string; bytes: Uint8Array; sha: string } {
  const ndjson = lines.map((line) => `${line}\n`).join('');
  const bytes = Buffer.from(ndjson, 'utf8');
  const sha = createHash('sha256').update(bytes).digest('hex');
  return { path: `${folder}/${sessionId}-${sha}.ndjson`, bytes, sha };
}

/** A real-writer-shaped capture: two advancing playback snapshots plus a close. */
function playingCapture(sessionId = SESSION): { path: string; bytes: Uint8Array; sha: string } {
  return capture(sessionId, [
    headerLine(sessionId, T0),
    eventLine(sessionId, 1, {
      receivedAtMs: T0 + 100,
      postedAtMs: T0,
      track: { uri: TRACK, name: 'Episode', artist: 'Host', album: 'Show', duration_ms: 60000 },
      playback: { is_playing: true, position_ms: 0 },
      raw: { id: TRACK, albumId: 'spotify:show:BBBBBBBBBBBBBBBBBBBBBB', timeSent: String(T0) },
    }),
    eventLine(sessionId, 2, {
      receivedAtMs: T0 + 10100,
      postedAtMs: T0 + 10000,
      track: { uri: TRACK, name: 'Episode', artist: 'Host', album: 'Show', duration_ms: 60000 },
      playback: { is_playing: true, position_ms: 10000 },
      raw: { id: TRACK, albumId: 'spotify:show:BBBBBBBBBBBBBBBBBBBBBB', timeSent: String(T0 + 10000) },
    }),
    endLine(sessionId, T0 + 20000, 2),
  ]);
}

describe('observer projection', () => {
  it('maps a valid real-writer-shaped capture to ingest and run payloads', () => {
    const file = playingCapture();
    const result = projectObserver([file]);

    expect(result.captures).toHaveLength(1);
    const [cap] = result.captures;
    expect(cap.path).toBe(file.path);
    expect(cap.sha).toBe(file.sha);
    expect(cap.session).toMatchObject({
      session_id: SESSION,
      contract_version: 1,
      started_at: iso(T0),
      start_offset_minutes: 0,
      zone_id: 'UTC',
      observer_version: '0.2.3',
      observer_build: 6,
      spotify_version: '9.2.2.2593',
      device_manufacturer: 'Test',
      duration_unit: 'ms',
      position_unit: 'ms',
      end_reason: 'user_clear',
      declared_event_count: 2,
    });
    expect(cap.events).toHaveLength(2);
    expect(cap.events[0]).toMatchObject({
      seq: 1,
      source_line: 2,
      event_type: 'playback_state_changed',
      received_at: iso(T0 + 100),
      received_at_source: iso(T0 + 100),
      posted_at: iso(T0),
      posted_at_source_ms: T0,
      spotify_uri: TRACK,
      item_name: 'Episode',
      creator_name: 'Host',
      collection_name: 'Show',
      album_uri: 'spotify:show:BBBBBBBBBBBBBBBBBBBBBB',
      item_duration_ms: 60000,
      is_playing: true,
      position_ms: 0,
    });
    // Raw extras must never leak into the payload.
    expect(cap.events[0]).not.toHaveProperty('raw');

    expect(result.runs).toHaveLength(3);
    expect(result.runs.map((r) => r.minutes)).toEqual([5, 15, 30]);
    for (const run of result.runs) {
      expect(run.scope).toBe('observer_snapshot');
      expect(run.hashes).toEqual([file.sha]);
      expect(run.sessions).toHaveLength(1);
      expect(run.plays).toHaveLength(1);
      expect(run.plays[0]).toMatchObject({
        source_record_number: 1,
        listened_ms: 10000,
        content_type: 'podcast',
        spotify_uri: TRACK,
        net_position_change_ms: 10000,
      });
      expect(run.links).toHaveLength(2);
      expect(run.supported).toHaveLength(1);
      expect(run.supported[0]).toMatchObject({ capture_id: SESSION, from_seq: 1, to_seq: 2, estimated_ms: 10000 });
    }
  });

  it('projects track identity and playback from raw extras for legacy captures', () => {
    const legacy = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, {
        receivedAtMs: T0 + 100,
        postedAtMs: T0,
        raw: {
          id: 'spotify:episode:LEGACYLEGACYLEGACYLEGACY',
          track: 'Legacy Episode',
          artist: 'Legacy Host',
          album: 'Legacy Show',
          length: '60000',
          playing: 'true',
          playbackPosition: '0',
          timeSent: String(T0),
        },
      }),
    ]);
    const [cap] = projectObserver([legacy]).captures;
    expect(cap.events[0]).toMatchObject({
      spotify_uri: 'spotify:episode:LEGACYLEGACYLEGACYLEGACY',
      item_name: 'Legacy Episode',
      creator_name: 'Legacy Host',
      collection_name: 'Legacy Show',
      item_duration_ms: 60000,
      is_playing: true,
      position_ms: 0,
    });
    expect(cap.events[0]).not.toHaveProperty('raw');
  });

  it('guards invalid numeric raw extras instead of emitting bad numbers', () => {
    const guarded = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, {
        receivedAtMs: T0 + 100,
        postedAtMs: T0,
        raw: {
          id: TRACK,
          track: 'Bad Numbers',
          length: 'not-a-number',
          playing: 'true',
          playbackPosition: '99999999999999999999999999',
          timeSent: String(T0),
        },
      }),
    ]);
    const [cap] = projectObserver([guarded]).captures;
    expect(cap.events[0]).not.toHaveProperty('item_duration_ms');
    expect(cap.events[0]).not.toHaveProperty('position_ms');
    expect(cap.events[0].is_playing).toBe(true);
  });

  it('is deterministic for the same input', () => {
    const file = playingCapture();
    const first = projectObserver([file]);
    const second = projectObserver([file]);
    expect(second).toEqual(first);
    expect(projectObserver([file, file])).toEqual(first);
  });

  it('deduplicates exact hashes regardless of input order', () => {
    const file = playingCapture();
    const other = playingCapture('20250101T120100Z-c3d4');
    const result = projectObserver([file, other, file]);
    expect(result.captures).toHaveLength(2);
    expect(result.runs[0].hashes).toHaveLength(2);
  });

  it('rejects empty input', () => {
    expect(() => projectObserver([])).toThrow(/empty input/);
  });

  it('rejects a filename whose sha256 does not match the bytes', () => {
    const file = playingCapture();
    const badPath = `${USER_FOLDER}/${SESSION}-${'a'.repeat(64)}.ndjson`;
    expect(() => projectObserver([{ path: badPath, bytes: file.bytes }])).toThrow(/sha256 mismatch/);
  });

  it('rejects a filename whose session_id does not match the header', () => {
    const file = playingCapture();
    const badPath = `${USER_FOLDER}/20250101T120000Z-ffff-${file.sha}.ndjson`;
    expect(() => projectObserver([{ path: badPath, bytes: file.bytes }])).toThrow(/identity mismatch/);
  });

  it('rejects a non-UUID owner folder and a non-timestamp session stem', () => {
    const file = playingCapture();
    expect(() => projectObserver([{ path: `owner/${SESSION}-${file.sha}.ndjson`, bytes: file.bytes }])).toThrow(
      /object name/,
    );
    expect(() => projectObserver([{ path: `${USER_FOLDER}/session-${file.sha}.ndjson`, bytes: file.bytes }])).toThrow(
      /object name/,
    );
  });

  it('rejects captures from more than one owner', () => {
    const a = playingCapture();
    const b = capture(SESSION, [headerLine(SESSION, T0), endLine(SESSION, T0 + 1, 0)], OTHER_FOLDER);
    expect(() => projectObserver([a, b])).toThrow(/multiple owners/);
  });

  it('rejects a non-v1 schema and an unknown schema', () => {
    const badVersion = capture(SESSION, [
      headerLine(SESSION, T0).replace('"schema_version":1', '"schema_version":2'),
      eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0 }),
    ]);
    expect(() => projectObserver([badVersion])).toThrow(/schema version/);

    const badSchema = capture(SESSION, [
      headerLine(SESSION, T0).replace('spotify.playback-event', 'spotify.other-event'),
      eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0 }),
    ]);
    expect(() => projectObserver([badSchema])).toThrow(/schema/);
  });

  it('rejects a timestamp string that does not match its epoch milliseconds', () => {
    const header = headerObject(SESSION, T0);
    header.started_at_ms = T0 + 1;
    const file = capture(SESSION, [JSON.stringify(header), eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0 })]);
    expect(() => projectObserver([file])).toThrow(/timestamp mismatch/);
  });

  it('rejects invalid utf-8 bytes', () => {
    const bytes = new Uint8Array([0x68, 0x65, 0x61, 0xff, 0xfe]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    expect(() => projectObserver([{ path: `${USER_FOLDER}/${SESSION}-${sha}.ndjson`, bytes }])).toThrow(/utf-8/);
  });

  it('rejects a non-contiguous event sequence and a mismatched end count', () => {
    const gapped = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0 }),
      eventLine(SESSION, 3, { receivedAtMs: T0 + 200, postedAtMs: T0 + 100 }),
    ]);
    expect(() => projectObserver([gapped])).toThrow(/sequence/);

    const wrongCount = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0 }),
      endLine(SESSION, T0 + 20000, 2),
    ]);
    expect(() => projectObserver([wrongCount])).toThrow(/count mismatch/);
  });

  it('rejects conflicting variants of the same session', () => {
    const a = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0, playback: { is_playing: true, position_ms: 0 } }),
    ]);
    const b = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0, playback: { is_playing: false, position_ms: 0 } }),
    ]);
    expect(a.sha).not.toBe(b.sha);
    expect(() => projectObserver([a, b])).toThrow(/conflicting/);
  });

  it('accepts an interrupted capture with no session_end', () => {
    const file = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, {
        receivedAtMs: T0 + 100,
        postedAtMs: T0,
        track: { uri: TRACK, name: 'Episode', artist: 'Host', album: 'Show', duration_ms: 60000 },
        playback: { is_playing: true, position_ms: 0 },
      }),
      eventLine(SESSION, 2, {
        receivedAtMs: T0 + 10100,
        postedAtMs: T0 + 10000,
        track: { uri: TRACK, name: 'Episode', artist: 'Host', album: 'Show', duration_ms: 60000 },
        playback: { is_playing: true, position_ms: 10000 },
      }),
    ]);
    const result = projectObserver([file]);
    expect(result.captures).toHaveLength(1);
    expect(result.captures[0].session).not.toHaveProperty('declared_event_count');
    expect(result.captures[0].session).not.toHaveProperty('ended_at');
    expect(result.runs[0].plays).toHaveLength(1);
  });

  it('rejects a file whose first record is not a session_header', () => {
    const file = capture(SESSION, [
      eventLine(SESSION, 1, { receivedAtMs: T0 + 100, postedAtMs: T0 }),
    ]);
    expect(() => projectObserver([file])).toThrow(/session_header/);
  });

  it('never includes the path or owner identifier in errors', () => {
    const file = playingCapture();
    const badPath = `${USER_FOLDER}/${SESSION}-${'a'.repeat(64)}.ndjson`;
    const error = (() => {
      try {
        projectObserver([{ path: badPath, bytes: file.bytes }]);
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error).not.toBeNull();
    expect(error!.message).not.toContain(USER_FOLDER);
    expect(error!.message).not.toContain(badPath);
    expect(error!.message).not.toContain(SESSION);
  });

  it('produces byte-identical runId and run payloads when hydrating prior captures from Postgres rows', () => {
    // Capture 1: normal typed track + playback with two advancing snapshots and a pause.
    const cap1 = capture('20250101T120000Z-a1b2', [
      headerLine('20250101T120000Z-a1b2', T0),
      eventLine('20250101T120000Z-a1b2', 1, {
        receivedAtMs: T0 + 100,
        postedAtMs: T0,
        track: { uri: TRACK, name: 'Episode 1', artist: 'Host', album: 'Show', duration_ms: 120000 },
        playback: { is_playing: true, position_ms: 0 },
      }),
      eventLine('20250101T120000Z-a1b2', 2, {
        receivedAtMs: T0 + 30100,
        postedAtMs: T0 + 30000,
        track: { uri: TRACK, name: 'Episode 1', artist: 'Host', album: 'Show', duration_ms: 120000 },
        playback: { is_playing: true, position_ms: 30000 },
      }),
      eventLine('20250101T120000Z-a1b2', 3, {
        receivedAtMs: T0 + 60100,
        postedAtMs: T0 + 60000,
        track: { uri: TRACK, name: 'Episode 1', artist: 'Host', album: 'Show', duration_ms: 120000 },
        playback: { is_playing: false, position_ms: 60000 },
      }),
      endLine('20250101T120000Z-a1b2', T0 + 61000, 3),
    ]);

    // Capture 2: 10 minutes later (splits 5-min window, stays in 15- and 30-min windows),
    // legacy raw-only fields + interrupted capture (no session_end).
    const t2 = T0 + 10 * 60_000;
    const track2 = 'spotify:track:CCCCCCCCCCCCCCCCCCCCCC';
    const cap2 = capture('20250101T121000Z-c3d4', [
      headerLine('20250101T121000Z-c3d4', t2),
      eventLine('20250101T121000Z-c3d4', 1, {
        receivedAtMs: t2 + 120,
        postedAtMs: t2,
        raw: {
          id: track2,
          track: 'Song 2',
          artist: 'Artist 2',
          album: 'Album 2',
          length: '180000',
          playing: 'true',
          playbackPosition: '0',
          timeSent: String(t2),
        },
      }),
      eventLine('20250101T121000Z-c3d4', 2, {
        receivedAtMs: t2 + 20120,
        postedAtMs: t2 + 20000,
        raw: {
          id: track2,
          track: 'Song 2',
          artist: 'Artist 2',
          album: 'Album 2',
          length: '180000',
          playing: 'true',
          playbackPosition: '20000',
          timeSent: String(t2 + 20000),
        },
      }),
    ]);

    // Capture 3: newly downloaded capture 20 minutes after cap2 (splits 5 & 15, stays in 30).
    const t3 = t2 + 20 * 60_000;
    const track3 = 'spotify:track:DDDDDDDDDDDDDDDDDDDDDD';
    const cap3 = capture('20250101T123000Z-e5f6', [
      headerLine('20250101T123000Z-e5f6', t3),
      eventLine('20250101T123000Z-e5f6', 1, {
        receivedAtMs: t3 + 50,
        postedAtMs: t3,
        track: { uri: track3, name: 'Song 3', artist: 'Artist 3', album: 'Album 3', duration_ms: 210000 },
        playback: { is_playing: true, position_ms: 0 },
      }),
      eventLine('20250101T123000Z-e5f6', 2, {
        receivedAtMs: t3 + 15050,
        postedAtMs: t3 + 15000,
        track: { uri: track3, name: 'Song 3', artist: 'Artist 3', album: 'Album 3', duration_ms: 210000 },
        playback: { is_playing: true, position_ms: 15000 },
      }),
      endLine('20250101T123000Z-e5f6', t3 + 16000, 2),
    ]);

    // Full raw NDJSON projection over all 3 captures.
    const full = projectObserver([cap1, cap2, cap3]);

    // Simulate cap1 and cap2 already persisted to Postgres `observer_sessions` + `observer_events`.
    const priorProjection = projectObserver([cap1, cap2]);
    const hydrated = priorProjection.captures.map((c) => {
      const stored: IStoredCapture = {
        sha: c.sha,
        path: c.path,
        session: c.session as unknown as IStoredSessionRow,
        // Postgres bigint columns may be returned as strings; verify string coercion works too.
        events: c.events.map((e) => ({
          ...(e as unknown as IStoredEventRow),
          posted_at_source_ms:
            e.posted_at_source_ms !== undefined ? String(e.posted_at_source_ms) : null,
          item_duration_ms:
            e.item_duration_ms !== undefined ? String(e.item_duration_ms) : null,
          position_ms: e.position_ms !== undefined ? String(e.position_ms) : null,
        })),
      };
      const source = hydrateStoredCapture(stored, c.path);
      expect(source).not.toBeNull();
      return source!;
    });

    const incremental = projectObserverIncremental([cap3], hydrated);

    // Only the newly downloaded capture is emitted for ingest_capture.
    expect(incremental.captures).toHaveLength(1);
    expect(incremental.captures[0].sha).toBe(cap3.sha);

    // Runs across 5, 15, and 30 minute windows must be byte-identical to full raw projection.
    expect(incremental.runs.map((r) => r.minutes)).toEqual([5, 15, 30]);
    expect(JSON.stringify(incremental.runs)).toBe(JSON.stringify(full.runs));
    for (let i = 0; i < 3; i += 1) {
      expect(incremental.runs[i].runId).toBe(full.runs[i].runId);
    }
  });
});
