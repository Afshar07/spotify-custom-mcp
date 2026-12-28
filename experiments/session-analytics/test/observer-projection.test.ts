import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { projectObserver, safeObserverProjectionReason } from '../src/observer-projection.ts';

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

  it('imports an empty optional album as absent without losing playback', () => {
    const file = capture(SESSION, [
      headerLine(SESSION, T0),
      eventLine(SESSION, 1, {
        receivedAtMs: T0 + 100, postedAtMs: T0,
        track: { uri: TRACK, name: 'Episode', artist: 'Host', album: '', duration_ms: 60000 },
        playback: { is_playing: true, position_ms: 0 },
        raw: { album: '' },
      }),
      eventLine(SESSION, 2, {
        receivedAtMs: T0 + 10100, postedAtMs: T0 + 10000,
        track: { uri: TRACK, name: 'Episode', artist: 'Host', album: '', duration_ms: 60000 },
        playback: { is_playing: true, position_ms: 10000 },
      }),
      endLine(SESSION, T0 + 20000, 2),
    ]);
    const result = projectObserver([file]);
    expect(result.captures[0].events).toHaveLength(2);
    expect(result.captures[0].events[0]).not.toHaveProperty('collection_name');
    for (const run of result.runs) expect(run.plays[0].listened_ms).toBe(10000);
  });

  it('rejects invalid album types and logs only safe diagnostic context', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const file = capture(SESSION, [
        headerLine(SESSION, T0),
        eventLine(SESSION, 1, {
          receivedAtMs: T0 + 100,
          track: { uri: TRACK, album: { value: 'private fixture value' } },
        }),
      ]);
      expect(() => projectObserver([file])).toThrow(/invalid record field/);
      const logs = JSON.stringify(warn.mock.calls);
      expect(logs).toContain('album');
      expect(logs).toContain(file.sha.slice(0, 12));
      expect(logs).not.toContain('private fixture value');
      expect(logs).not.toContain(USER_FOLDER);
      expect(logs).not.toContain(file.path);
      expect(safeObserverProjectionReason(new Error('private fixture value'))).toBe('unclassified projection exception');
    } finally { warn.mockRestore(); }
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
});
