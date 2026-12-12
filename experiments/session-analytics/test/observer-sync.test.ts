import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SyncError,
  buildSyncSql,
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
} from '../src/observer-sync.ts';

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
});
