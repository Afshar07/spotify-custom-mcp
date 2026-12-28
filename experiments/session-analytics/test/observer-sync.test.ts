import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_DOWNLOAD_CONCURRENCY,
  INACTIVITY_MINUTES,
  SyncError,
  buildSyncSql,
  downloadAll,
  jsonToHex,
  normalizeListedName,
  parsePublishOutput,
  planCaptureIngest,
  planRunPublish,
  syncObserver,
  validateConfig,
  type IDbState,
  type IObserverSyncConfig,
  type IObserverSyncDeps,
  type IProjectedCapture,
  type IProjectedRun,
  type IStoredCapture,
} from '../src/observer-sync.ts';
import { RECONSTRUCTION_VERSION } from '../src/reconstruct.ts';

const { mockProjectObserver } = vi.hoisted(() => ({ mockProjectObserver: vi.fn() }));
vi.mock('../src/observer-projection.ts', () => ({ projectObserver: mockProjectObserver }));

const OWNER = '00000000-0000-4000-8000-000000000001';
const cfg: IObserverSyncConfig = {
  projectRef: 'a'.repeat(20),
  serviceKey: 'secret-key',
  ownerId: OWNER,
};

/** A capture object: deterministic bytes, a valid upload name, and its digest. */
function makeCapture(suffix: string): { bytes: Uint8Array; name: string; hash: string } {
  const bytes = Buffer.from(`{"kind":"session_header","session_id":"S-${suffix}"}\n`, 'utf8');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const name = `20261201T120000Z-${suffix}-${hash}.ndjson`;
  return { bytes, name, hash };
}

function fixture(n: number): { captures: { name: string; hash: string }[]; objects: { name: string; id: string | null }[]; bytesByName: Map<string, Uint8Array> } {
  const captures = Array.from({ length: n }, (_, i) => makeCapture(`abcd${i}`));
  const objects = captures.map((c) => ({ name: c.name, id: `id-${c.hash}` }));
  const bytesByName = new Map(captures.map((c) => [`${OWNER}/${c.name}`, c.bytes]));
  return { captures, objects, bytesByName };
}

function projectionOf(captures: { name: string; hash: string }[]): { captures: IProjectedCapture[]; runs: IProjectedRun[] } {
  const capturesOut: IProjectedCapture[] = captures.map((c) => ({
    path: `${OWNER}/${c.name}`,
    sha: c.hash,
    session: { session_id: 'S' },
    events: [],
  }));
  const hashes = capturesOut.map((c) => c.sha);
  const runId = createHash('sha256').update(JSON.stringify(['cross-capture', 5, hashes])).digest('hex');
  const run = {
    runId,
    version: 'cross-capture',
    scope: 'observer_snapshot',
    minutes: 5,
    hashes,
    sessions: [],
    members: [],
    plays: [],
    links: [],
    supported: [],
    uncertain: [],
  };
  return { captures: capturesOut, runs: [run] };
}

function makeDeps(options: {
  objects?: { name: string; id: string | null }[];
  bytesByName?: Map<string, Uint8Array>;
  dbState?: IDbState;
  publishResult?: string;
} = {}): { deps: IObserverSyncDeps; calls: { list: number; download: number; publish: number; sql: string } } {
  const objects = options.objects ?? [];
  const bytesByName = options.bytesByName ?? new Map();
  const dbState = options.dbState ?? { imported: [], runs: [] };
  const publishResult = options.publishResult ?? '{"captures":0,"events":0,"runs":0,"plays":0}';
  const calls = { list: 0, download: 0, publish: 0, sql: '' };
  const deps: IObserverSyncDeps = {
    async listPage(_prefix, offset, limit) {
      calls.list += 1;
      return objects.slice(offset, offset + limit);
    },
    async downloadObject(key) {
      calls.download += 1;
      const bytes = bytesByName.get(key);
      if (!bytes) throw new SyncError('missing object', true);
      return bytes;
    },
    async readDbState() {
      return dbState;
    },
    async publish(sql) {
      calls.publish += 1;
      calls.sql = sql;
      return publishResult;
    },
  };
  return { deps, calls };
}

describe('validateConfig', () => {
  it('accepts a valid configuration', () => {
    expect(() => validateConfig(cfg)).not.toThrow();
  });
  it('rejects an invalid project reference', () => {
    expect(() => validateConfig({ ...cfg, projectRef: 'x' })).toThrow(SyncError);
  });
  it('rejects an invalid owner id', () => {
    expect(() => validateConfig({ ...cfg, ownerId: 'not-a-uuid' })).toThrow(SyncError);
  });
  it('rejects a missing service key', () => {
    expect(() => validateConfig({ ...cfg, serviceKey: '' })).toThrow(SyncError);
  });
});

describe('normalizeListedName', () => {
  it('accepts a bare capture basename and a prefixed key', () => {
    const { name } = makeCapture('abcd');
    expect(normalizeListedName({ name, id: 'x' }, OWNER)).toBe(name);
    expect(normalizeListedName({ name: `${OWNER}/${name}`, id: 'x' }, OWNER)).toBe(name);
  });
  it('rejects non-capture and nested names', () => {
    const { name } = makeCapture('abcd');
    expect(normalizeListedName({ name: 'junk.txt', id: 'x' }, OWNER)).toBeNull();
    expect(normalizeListedName({ name: `${OWNER}/sub/${name}`, id: 'x' }, OWNER)).toBeNull();
  });
});

describe('planCaptureIngest', () => {
  const capture: IProjectedCapture = { path: `${OWNER}/x.ndjson`, sha: 'a'.repeat(64), session: {}, events: [] };
  it('ingests a new capture', () => {
    expect(planCaptureIngest([capture], []).toIngest).toEqual([capture]);
  });
  it('skips an already-imported capture at the same path', () => {
    const plan = planCaptureIngest([capture], [{ sha: capture.sha, path: capture.path }]);
    expect(plan.toIngest).toEqual([]);
    expect(plan.skipped).toBe(1);
  });
  it('rejects a digest already imported under a different path', () => {
    expect(() => planCaptureIngest([capture], [{ sha: capture.sha, path: `${OWNER}/other.ndjson` }])).toThrow(SyncError);
  });
});

describe('planRunPublish', () => {
  const hashA = 'a'.repeat(64);
  it('publishes a new run', () => {
    const run: IProjectedRun = { runId: 'c'.repeat(64), hashes: [hashA] };
    expect(planRunPublish([run], []).toPublish).toEqual([run]);
  });
  it('skips an unchanged run by id', () => {
    const run: IProjectedRun = { runId: 'c'.repeat(64), hashes: [hashA] };
    const plan = planRunPublish([run], [{ runId: run.runId, hashes: [hashA] }]);
    expect(plan.toPublish).toEqual([]);
    expect(plan.skipped).toBe(1);
  });
});

describe('SQL building', () => {
  it('hex-encodes JSON payloads', () => {
    const hex = jsonToHex({ path: `${OWNER}/x.ndjson`, sha: 'a'.repeat(64) });
    expect(hex).toMatch(/^[0-9a-f]+$/);
    expect(Buffer.from(hex, 'hex').toString('utf8')).toContain(OWNER);
  });
  it('wraps the transaction with the regression guard, advisory lock, and summary', () => {
    const sql = buildSyncSql(
      ['a'.repeat(64)],
      [{ path: `${OWNER}/x.ndjson`, sha: 'a'.repeat(64), session: {}, events: [] }],
      [{ runId: 'c'.repeat(64), hashes: ['a'.repeat(64)] }],
    );
    expect(sql).toContain('begin;');
    expect(sql).toContain('pg_advisory_xact_lock');
    expect(sql).toContain('_observer_sync_hashes');
    expect(sql).toContain('listening_analytics.source_files');
    expect(sql).toContain("raise exception 'Observer source regression");
    expect(sql).toContain('listening_analytics.ingest_capture');
    expect(sql).toContain('listening_analytics.publish_observer_run');
    expect(sql).toContain('commit;');
    expect(sql).not.toContain(OWNER);
  });
  it('runs the guard under the lock before any insert', () => {
    const sql = buildSyncSql(
      ['a'.repeat(64)],
      [{ path: `${OWNER}/x.ndjson`, sha: 'a'.repeat(64), session: {}, events: [] }],
      [{ runId: 'c'.repeat(64), hashes: ['a'.repeat(64)] }],
    );
    const lock = sql.indexOf('pg_advisory_xact_lock');
    const guard = sql.indexOf('raise exception');
    const ingest = sql.indexOf('listening_analytics.ingest_capture');
    expect(lock).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(lock);
    expect(ingest).toBeGreaterThan(guard);
  });
  it('parses the aggregate summary and ignores blank lines', () => {
    expect(parsePublishOutput('\n\n{"captures":2,"events":5,"runs":1,"plays":3}\n')).toEqual({
      captures: 2,
      events: 5,
      runs: 1,
      plays: 3,
    });
  });
  it('fails when no summary is present', () => {
    expect(() => parsePublishOutput('\n\n')).toThrow(SyncError);
  });
});

describe('syncObserver', () => {
  beforeEach(() => {
    mockProjectObserver.mockReset();
  });

  it('lists, downloads, projects and publishes new work', async () => {
    const { captures, objects, bytesByName } = fixture(2);
    mockProjectObserver.mockReturnValue(projectionOf(captures));
    const { deps, calls } = makeDeps({
      objects,
      bytesByName,
      publishResult: '{"captures":2,"events":7,"runs":1,"plays":4}',
    });
    const summary = await syncObserver(cfg, deps);
    expect(calls.list).toBe(2);
    expect(calls.download).toBe(2);
    expect(calls.publish).toBe(1);
    expect(summary).toEqual({
      captures: 2,
      capturesIngested: 2,
      eventsIngested: 7,
      capturesSkipped: 0,
      runs: 1,
      runsPublished: 1,
      playsPublished: 4,
      runsSkipped: 0,
    });
    expect(mockProjectObserver).toHaveBeenCalledTimes(1);
  });

  it('runs a guard-only transaction when everything is already imported', async () => {
    const { captures, objects, bytesByName } = fixture(1);
    const projection = projectionOf(captures);
    mockProjectObserver.mockReturnValue(projection);
    const dbState: IDbState = {
      imported: projection.captures.map((c) => ({ sha: c.sha, path: c.path })),
      runs: projection.runs.map((r) => ({ runId: r.runId, hashes: r.hashes })),
    };
    const { deps, calls } = makeDeps({ objects, bytesByName, dbState });
    const summary = await syncObserver(cfg, deps);
    // No new work, but the regression guard still runs under the lock.
    expect(calls.publish).toBe(1);
    expect(calls.sql).toContain("raise exception 'Observer source regression");
    expect(summary.capturesSkipped).toBe(1);
    expect(summary.runsSkipped).toBe(1);
    expect(summary.capturesIngested).toBe(0);
    expect(summary.runsPublished).toBe(0);
  });

  it('reports zeros for an empty folder without projecting or publishing', async () => {
    mockProjectObserver.mockReturnValue({ captures: [], runs: [] });
    const { deps, calls } = makeDeps({ objects: [] });
    const summary = await syncObserver(cfg, deps);
    expect(summary.captures).toBe(0);
    expect(calls.publish).toBe(0);
    expect(mockProjectObserver).not.toHaveBeenCalled();
  });

  it('still publishes the guard when prior sources exist but the folder is empty', async () => {
    mockProjectObserver.mockReturnValue({ captures: [], runs: [] });
    const dbState: IDbState = {
      imported: [{ sha: 'deadbeef'.repeat(8), path: `${OWNER}/gone.ndjson` }],
      runs: [],
    };
    const { deps, calls } = makeDeps({ objects: [], dbState });
    const summary = await syncObserver(cfg, deps);
    // No short-circuit: the regression guard must run under the lock.
    expect(calls.publish).toBe(1);
    expect(summary.captures).toBe(0);
    expect(calls.sql).toContain('_observer_sync_hashes');
    expect(calls.sql).toContain("raise exception 'Observer source regression");
  });

  it('rejects a digest mismatch between the object name and its bytes', async () => {
    const { captures, objects, bytesByName } = fixture(1);
    const wrongName = `20261201T120000Z-abcd-${'0'.repeat(64)}.ndjson`;
    bytesByName.set(`${OWNER}/${wrongName}`, bytesByName.get(`${OWNER}/${captures[0].name}`)!);
    objects[0].name = wrongName;
    mockProjectObserver.mockReturnValue(projectionOf(captures));
    const { deps } = makeDeps({ objects, bytesByName });
    await expect(syncObserver(cfg, deps)).rejects.toThrow(SyncError);
  });

  it('retries when the listing changes under it, then succeeds', async () => {
    const { captures, objects, bytesByName } = fixture(1);
    mockProjectObserver.mockReturnValue(projectionOf(captures));
    let first = true;
    const deps: IObserverSyncDeps = {
      async listPage(_prefix, offset, limit) {
        if (first) {
          first = false;
          return [];
        }
        return objects.slice(offset, offset + limit);
      },
      async downloadObject(key) {
        return bytesByName.get(key)!;
      },
      async readDbState() {
        return { imported: [], runs: [] };
      },
      async publish() {
        return '{"captures":1,"events":0,"runs":1,"plays":0}';
      },
    };
    const summary = await syncObserver(cfg, deps);
    expect(summary.captures).toBe(1);
  });

  it('fails closed when the listing cannot stabilize', async () => {
    const { captures, bytesByName } = fixture(3);
    mockProjectObserver.mockReturnValue(projectionOf(captures));
    let n = 0;
    const deps: IObserverSyncDeps = {
      async listPage() {
        const c = captures[n % captures.length];
        n += 1;
        return [{ name: c.name, id: 'id' }];
      },
      async downloadObject(key) {
        return bytesByName.get(key)!;
      },
      async readDbState() {
        return { imported: [], runs: [] };
      },
      async publish() {
        return '{}';
      },
    };
    await expect(syncObserver(cfg, deps)).rejects.toThrow(SyncError);
  });

  it('skips all downloads when all listed hashes match imported captures and current-version runs, while still running the regression guard', async () => {
    const { captures, objects, bytesByName } = fixture(3);
    const sortedHashes = captures.map((c) => c.hash).sort();
    const runs = INACTIVITY_MINUTES.map((minutes) => ({
      runId: createHash('sha256')
        .update(JSON.stringify([RECONSTRUCTION_VERSION, minutes, sortedHashes]))
        .digest('hex'),
      hashes: sortedHashes,
      minutes,
      version: RECONSTRUCTION_VERSION,
    }));
    const dbState: IDbState = {
      imported: captures.map((c) => ({ sha: c.hash, path: `${OWNER}/${c.name}` })),
      runs,
    };
    const { deps, calls } = makeDeps({ objects, bytesByName, dbState });
    const summary = await syncObserver(cfg, deps);

    expect(calls.download).toBe(0);
    expect(mockProjectObserver).not.toHaveBeenCalled();
    expect(calls.publish).toBe(1);
    expect(calls.sql).toContain('pg_advisory_xact_lock');
    expect(calls.sql).toContain("raise exception 'Observer source regression");
    expect(summary).toEqual({
      captures: 3,
      capturesIngested: 0,
      eventsIngested: 0,
      capturesSkipped: 3,
      runs: 3,
      runsPublished: 0,
      playsPublished: 0,
      runsSkipped: 3,
    });
  });

  it('fails closed before downloading on imported path conflict or missing previously imported source', async () => {
    const { captures, objects, bytesByName } = fixture(2);
    // Path conflict: same sha imported under a different path.
    const conflictState: IDbState = {
      imported: [{ sha: captures[0].hash, path: `${OWNER}/20261201T115959Z-ffff-${captures[0].hash}.ndjson` }],
      runs: [],
    };
    const { deps: conflictDeps, calls: conflictCalls } = makeDeps({ objects, bytesByName, dbState: conflictState });
    await expect(syncObserver(cfg, conflictDeps)).rejects.toThrow(SyncError);
    expect(conflictCalls.download).toBe(0);

    // Missing source: an imported hash vanished from a non-empty listing.
    const missingState: IDbState = {
      imported: [{ sha: 'f'.repeat(64), path: `${OWNER}/20261201T110000Z-aaaa-${'f'.repeat(64)}.ndjson` }],
      runs: [],
    };
    const { deps: missingDeps, calls: missingCalls } = makeDeps({ objects, bytesByName, dbState: missingState });
    await expect(syncObserver(cfg, missingDeps)).rejects.toThrow(SyncError);
    expect(missingCalls.download).toBe(0);
  });

  it('downloads only 2 new captures out of 102 with 50ms latency and completes under 200ms (benchmark)', async () => {
    const T0 = 1_792_000_000_000;
    const makeValidCapture = (index: number) => {
      const hex = index.toString(16).padStart(4, '0');
      const sessionId = `20261201T120000Z-${hex}`;
      const startedAtMs = T0 + index * 60_000;
      const startedAt = new Date(startedAtMs).toISOString();
      const ev1Received = startedAtMs + 100;
      const ev2Received = startedAtMs + 10_100;
      const ev2Posted = startedAtMs + 10_000;
      const endedAtMs = startedAtMs + 20_000;
      const trackUri = `spotify:track:${String(index).padStart(22, '0')}`;
      const lines = [
        JSON.stringify({
          kind: 'session_header',
          schema: 'spotify.playback-event',
          schema_version: 1,
          session_id: sessionId,
          started_at: startedAt,
          started_at_ms: startedAtMs,
          zone_id: 'UTC',
        }),
        JSON.stringify({
          kind: 'playback_event',
          schema: 'spotify.playback-event',
          schema_version: 1,
          session_id: sessionId,
          seq: 1,
          type: 'playback_state_changed',
          received_at: new Date(ev1Received).toISOString(),
          received_at_ms: ev1Received,
          posted_at_ms: startedAtMs,
          track: { uri: trackUri, name: `Track ${index}`, artist: 'Artist', duration_ms: 180_000 },
          playback: { is_playing: true, position_ms: 0 },
        }),
        JSON.stringify({
          kind: 'playback_event',
          schema: 'spotify.playback-event',
          schema_version: 1,
          session_id: sessionId,
          seq: 2,
          type: 'playback_state_changed',
          received_at: new Date(ev2Received).toISOString(),
          received_at_ms: ev2Received,
          posted_at_ms: ev2Posted,
          track: { uri: trackUri, name: `Track ${index}`, artist: 'Artist', duration_ms: 180_000 },
          playback: { is_playing: true, position_ms: 10_000 },
        }),
        JSON.stringify({
          kind: 'session_end',
          schema: 'spotify.playback-event',
          schema_version: 1,
          session_id: sessionId,
          ended_at: new Date(endedAtMs).toISOString(),
          ended_at_ms: endedAtMs,
          event_count: 2,
          reason: 'user_clear',
        }),
      ];
      const bytes = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const hash = createHash('sha256').update(bytes).digest('hex');
      const name = `${sessionId}-${hash}.ndjson`;
      const path = `${OWNER}/${name}`;
      const stored: IStoredCapture = {
        sha: hash,
        path,
        session: {
          session_id: sessionId,
          contract_version: 1,
          started_at: startedAt,
          started_at_source: startedAt,
          zone_id: 'UTC',
          ended_at: new Date(endedAtMs).toISOString(),
          ended_at_source: new Date(endedAtMs).toISOString(),
          end_reason: 'user_clear',
          declared_event_count: 2,
        },
        events: [
          {
            seq: 1,
            event_type: 'playback_state_changed',
            received_at: new Date(ev1Received).toISOString(),
            received_at_source: new Date(ev1Received).toISOString(),
            posted_at: startedAt,
            posted_at_source_ms: startedAtMs,
            spotify_uri: trackUri,
            item_name: `Track ${index}`,
            creator_name: 'Artist',
            item_duration_ms: 180_000,
            is_playing: true,
            position_ms: 0,
          },
          {
            seq: 2,
            event_type: 'playback_state_changed',
            received_at: new Date(ev2Received).toISOString(),
            received_at_source: new Date(ev2Received).toISOString(),
            posted_at: new Date(ev2Posted).toISOString(),
            posted_at_source_ms: ev2Posted,
            spotify_uri: trackUri,
            item_name: `Track ${index}`,
            creator_name: 'Artist',
            item_duration_ms: 180_000,
            is_playing: true,
            position_ms: 10_000,
          },
        ],
      };
      return { name, path, hash, bytes, stored };
    };

    const all = Array.from({ length: 102 }, (_, i) => makeValidCapture(i));
    const imported = all.slice(0, 100);
    const objects = all.map((c) => ({ name: c.name, id: `id-${c.hash}` }));
    const bytesByPath = new Map(all.map((c) => [c.path, c.bytes]));
    const storedBySha = new Map(imported.map((c) => [c.hash, c.stored]));

    let downloadCalls = 0;
    let publishCalls = 0;
    const deps: IObserverSyncDeps = {
      async listPage(_prefix, offset, limit) {
        return objects.slice(offset, offset + limit);
      },
      async downloadObject(key) {
        downloadCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const bytes = bytesByPath.get(key);
        if (!bytes) throw new SyncError('missing object', true);
        return bytes;
      },
      async readDbState() {
        return {
          imported: imported.map((c) => ({ sha: c.hash, path: c.path })),
          runs: [],
        };
      },
      async readImportedCaptures(shas) {
        return shas.map((sha) => storedBySha.get(sha)).filter((x): x is IStoredCapture => x !== undefined);
      },
      async publish() {
        publishCalls += 1;
        return '{"captures":2,"events":4,"runs":3,"plays":102}';
      },
    };

    const startMs = performance.now();
    const summary = await syncObserver(cfg, deps);
    const elapsedMs = performance.now() - startMs;

    expect(downloadCalls).toBe(2);
    expect(elapsedMs).toBeLessThan(200);
    expect(publishCalls).toBe(1);
    expect(summary).toEqual({
      captures: 102,
      capturesIngested: 2,
      eventsIngested: 4,
      capturesSkipped: 100,
      runs: 3,
      runsPublished: 3,
      playsPublished: 102,
      runsSkipped: 0,
    });
  });

  it('falls back to downloading only previously imported captures that lack complete Postgres rows', async () => {
    const T0 = 1_792_000_000_000;
    const buildCap = (hex: string, offsetMs: number) => {
      const sessionId = `20261201T120000Z-${hex}`;
      const startedAtMs = T0 + offsetMs;
      const startedAt = new Date(startedAtMs).toISOString();
      const ev1 = startedAtMs + 100;
      const endedAtMs = startedAtMs + 5000;
      const lines = [
        JSON.stringify({
          kind: 'session_header',
          schema: 'spotify.playback-event',
          schema_version: 1,
          session_id: sessionId,
          started_at: startedAt,
          started_at_ms: startedAtMs,
          zone_id: 'UTC',
        }),
        JSON.stringify({
          kind: 'playback_event',
          schema: 'spotify.playback-event',
          schema_version: 1,
          session_id: sessionId,
          seq: 1,
          type: 'playback_state_changed',
          received_at: new Date(ev1).toISOString(),
          received_at_ms: ev1,
          posted_at_ms: startedAtMs,
          track: { uri: 'spotify:track:1111111111111111111111', name: 'Song', artist: 'Artist', duration_ms: 180_000 },
          playback: { is_playing: true, position_ms: 0 },
        }),
        JSON.stringify({
          kind: 'session_end',
          schema: 'spotify.playback-event',
          schema_version: 1,
          session_id: sessionId,
          ended_at: new Date(endedAtMs).toISOString(),
          ended_at_ms: endedAtMs,
          event_count: 1,
          reason: 'user_clear',
        }),
      ];
      const bytes = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const hash = createHash('sha256').update(bytes).digest('hex');
      const name = `${sessionId}-${hash}.ndjson`;
      const path = `${OWNER}/${name}`;
      const stored: IStoredCapture = {
        sha: hash,
        path,
        session: {
          session_id: sessionId,
          contract_version: 1,
          started_at: startedAt,
          started_at_source: startedAt,
          zone_id: 'UTC',
          ended_at: new Date(endedAtMs).toISOString(),
          ended_at_source: new Date(endedAtMs).toISOString(),
          end_reason: 'user_clear',
          declared_event_count: 1,
        },
        events: [
          {
            seq: 1,
            event_type: 'playback_state_changed',
            received_at: new Date(ev1).toISOString(),
            received_at_source: new Date(ev1).toISOString(),
            posted_at: startedAt,
            posted_at_source_ms: startedAtMs,
            spotify_uri: 'spotify:track:1111111111111111111111',
            item_name: 'Song',
            creator_name: 'Artist',
            item_duration_ms: 180_000,
            is_playing: true,
            position_ms: 0,
          },
        ],
      };
      return { name, path, hash, bytes, stored };
    };

    const completeCap = buildCap('0001', 0);
    const incompleteCap = buildCap('0002', 60_000);
    const newCap = buildCap('0003', 120_000);
    const all = [completeCap, incompleteCap, newCap];
    const downloadedKeys: string[] = [];

    const deps: IObserverSyncDeps = {
      async listPage(_prefix, offset, limit) {
        return all.map((c) => ({ name: c.name, id: `id-${c.hash}` })).slice(offset, offset + limit);
      },
      async downloadObject(key) {
        downloadedKeys.push(key);
        return all.find((c) => c.path === key)!.bytes;
      },
      async readDbState() {
        return {
          imported: [
            { sha: completeCap.hash, path: completeCap.path },
            { sha: incompleteCap.hash, path: incompleteCap.path },
          ],
          runs: [],
        };
      },
      async readImportedCaptures() {
        // Return complete rows for completeCap, but missing events for incompleteCap.
        return [
          completeCap.stored,
          { ...incompleteCap.stored, events: [] },
        ];
      },
      async publish() {
        return '{"captures":1,"events":1,"runs":3,"plays":1}';
      },
    };

    const summary = await syncObserver(cfg, deps);
    expect(downloadedKeys.sort()).toEqual([incompleteCap.path, newCap.path].sort());
    expect(summary.captures).toBe(3);
    expect(summary.capturesSkipped).toBe(2);
    expect(summary.capturesIngested).toBe(1);
  });
});

describe('downloadAll', () => {
  it('never exceeds the configured concurrency cap and returns files in sorted name order even when resolving out of order', async () => {
    const captures = Array.from({ length: 12 }, (_, i) => makeCapture(i.toString(16).padStart(4, '0')));
    const bytesByPath = new Map(captures.map((c) => [`${OWNER}/${c.name}`, c.bytes]));
    // Pass names in reverse order to also verify sorting.
    const unsortedNames = captures.map((c) => c.name).reverse();
    const expectedSortedNames = [...unsortedNames].sort();

    let inFlight = 0;
    let peakConcurrency = 0;
    const concurrencyCap = 3;

    const results = await downloadAll(
      {
        async downloadObject(key) {
          inFlight += 1;
          peakConcurrency = Math.max(peakConcurrency, inFlight);
          // Earlier sorted items resolve slower so completions arrive out of order.
          const idx = expectedSortedNames.findIndex((n) => `${OWNER}/${n}` === key);
          const delayMs = (expectedSortedNames.length - idx) * 4;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          inFlight -= 1;
          return bytesByPath.get(key)!;
        },
      },
      OWNER,
      unsortedNames,
      { concurrency: concurrencyCap },
    );

    expect(DEFAULT_DOWNLOAD_CONCURRENCY).toBe(8);
    expect(peakConcurrency).toBeLessThanOrEqual(concurrencyCap);
    expect(peakConcurrency).toBe(concurrencyCap);
    expect(results.map((r) => r.name)).toEqual(expectedSortedNames);
  });

  it('rejects a digest mismatch and aborts remaining downloads', async () => {
    const captures = Array.from({ length: 6 }, (_, i) => makeCapture(i.toString(16).padStart(4, '0')));
    const badName = `20261201T120000Z-0000-${'0'.repeat(64)}.ndjson`;
    const names = [badName, ...captures.slice(1).map((c) => c.name)];
    const bytesByPath = new Map(captures.map((c) => [`${OWNER}/${c.name}`, c.bytes]));
    bytesByPath.set(`${OWNER}/${badName}`, captures[0].bytes);

    let abortedSignals = 0;
    await expect(
      downloadAll(
        {
          async downloadObject(key, signal) {
            signal?.addEventListener('abort', () => {
              abortedSignals += 1;
            });
            if (key !== `${OWNER}/${badName}`) {
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return bytesByPath.get(key)!;
          },
        },
        OWNER,
        names,
        { concurrency: 2 },
      ),
    ).rejects.toThrow(SyncError);
    expect(abortedSignals).toBeGreaterThan(0);
  });

  it('rejects when cumulative bytes exceed the total download limit across workers', async () => {
    const captures = Array.from({ length: 4 }, (_, i) => makeCapture(i.toString(16).padStart(4, '0')));
    const bytesByPath = new Map(captures.map((c) => [`${OWNER}/${c.name}`, c.bytes]));
    const singleLen = captures[0].bytes.length;

    await expect(
      downloadAll(
        {
          async downloadObject(key) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return bytesByPath.get(key)!;
          },
        },
        OWNER,
        captures.map((c) => c.name),
        { concurrency: 4, maxTotalBytes: singleLen * 2 },
      ),
    ).rejects.toThrow(/download limit/);
  });
});
