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
  publishObserverPlanInTransaction,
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
import { RECONSTRUCTION_VERSION } from '../src/reconstruct.ts';

const { mockProjectObserver } = vi.hoisted(() => ({ mockProjectObserver: vi.fn() }));
vi.mock('../src/observer-projection.ts', () => ({ projectObserver: mockProjectObserver, safeObserverProjectionReason: () => 'unclassified projection exception' }));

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

describe('bounded parameterized publisher', () => {
  const hashes = ['a'.repeat(64)];
  const captures: IProjectedCapture[] = [{ path: 'private path', sha: hashes[0], session: {}, events: [] }];
  const runs: IProjectedRun[] = [{ runId: 'c'.repeat(64), hashes }];
  it('locks, guards, then sends one payload per query without interpolation', async () => {
    const query = vi.fn(async (statement: string, _parameters: (string | number)[]) => {
      if (statement.includes('pg_advisory')) return [];
      if (statement.includes('source_files')) return [{ missing: false }];
      if (statement.includes('ingest_capture')) return [{ n: 2 }];
      if (statement.includes('publish_observer_run')) return [{ n: '3' }];
      throw new Error('unexpected query');
    });
    expect(await publishObserverPlanInTransaction(query, hashes, captures, runs)).toEqual({ captures: 1, events: 2, runs: 1, plays: 3 });
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    expect(query.mock.calls[1][0]).toContain('$1::text::jsonb');
    expect(query.mock.calls[2][0]).not.toContain('private path');
    expect(JSON.parse(String(query.mock.calls[2][1][0]))).toEqual(captures[0]);
    expect(JSON.parse(String(query.mock.calls[3][1][0]))).toEqual(runs[0]);
  });
  it('rejects a missing source under the lock before writing', async () => {
    const query = vi.fn(async (statement: string, _parameters: (string | number)[]) =>
      statement.includes('source_files') ? [{ missing: true }] : []);
    await expect(publishObserverPlanInTransaction(query, hashes, captures, runs)).rejects.toThrow(/source regression/);
    expect(query).toHaveBeenCalledTimes(2);
  });
  it('propagates a publish failure so the transaction can roll back', async () => {
    const query = vi.fn(async (statement: string, _parameters: (string | number)[]) => {
      if (statement.includes('publish_observer_run')) throw new Error('test failure');
      return statement.includes('source_files') ? [{ missing: false }] : [{ n: 1 }];
    });
    await expect(publishObserverPlanInTransaction(query, hashes, captures, runs)).rejects.toThrow('test failure');
  });
  it('uses the bounded path instead of building a hex script when provided', async () => {
    const f = fixture(1);
    const projection = projectionOf(f.captures);
    mockProjectObserver.mockReturnValue(projection);
    const { deps, calls } = makeDeps(f);
    deps.publishPlan = vi.fn(async () => ({ captures: 1, events: 2, runs: 1, plays: 3 }));
    const result = await syncObserver(cfg, deps);
    expect(calls.publish).toBe(0);
    expect(deps.publishPlan).toHaveBeenCalledWith([f.captures[0].hash], projection.captures, projection.runs);
    expect(result.eventsIngested).toBe(2);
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

  it('reconstructs overlapping old and new captures from the exact raw bytes, not normalized DB rows', async () => {
    const actual = await vi.importActual<typeof import('../src/observer-projection.ts')>(
      '../src/observer-projection.ts',
    );
    const t0 = 1_792_000_000_000;
    const uri = 'spotify:track:AAAAAAAAAAAAAAAAAAAAAA';
    const makeValid = (suffix: string, receiptOffset: number) => {
      const sessionId = `20261201T120000Z-${suffix}`;
      const header = {
        kind: 'session_header', schema: 'spotify.playback-event', schema_version: 1,
        session_id: sessionId, started_at: new Date(t0).toISOString(), started_at_ms: t0,
      };
      const events = [0, 30_000, 60_000].map((position, index) => {
        const postedAt = t0 + position;
        const receivedAt = postedAt + receiptOffset;
        return {
          kind: 'playback_event', schema: 'spotify.playback-event', schema_version: 1,
          session_id: sessionId, seq: index + 1, type: 'playback_state_changed',
          received_at: new Date(receivedAt).toISOString(), received_at_ms: receivedAt,
          posted_at_ms: postedAt,
          track: { uri, name: 'Synthetic song', artist: 'Synthetic artist', duration_ms: 180_000 },
          playback: { is_playing: index < 2, position_ms: position },
          // Strong cross-capture dedup requires the original raw payload, which
          // observer_events does not include.
          raw: {
            id: uri, track: 'Synthetic song', artist: 'Synthetic artist',
            length: '180000', playing: String(index < 2), playbackPosition: String(position),
            timeSent: String(postedAt),
          },
        };
      });
      // An interrupted/open capture also cannot prove completeness via an end count.
      const bytes = Buffer.from([header, ...events].map((row) => JSON.stringify(row)).join('\n') + '\n');
      const sha = createHash('sha256').update(bytes).digest('hex');
      const name = `${sessionId}-${sha}.ndjson`;
      return { sha, name, path: `${OWNER}/${name}`, bytes };
    };
    const old = makeValid('a1b2', 100);
    const next = makeValid('c3d4', 150);
    const originals = [old, next];
    const prior = actual.projectObserver([old]);
    const expected = actual.projectObserver(originals);
    // The original evidence must collapse matching snapshots, rather than
    // treating equal posted times as a conflicting playback-state bucket.
    expect(expected.runs.every((run) => run.supported.length > 0)).toBe(true);
    mockProjectObserver.mockImplementation(actual.projectObserver);
    const { deps, calls } = makeDeps({
      objects: originals.map((cap) => ({ name: cap.name, id: cap.sha })),
      bytesByName: new Map(originals.map((cap) => [cap.path, cap.bytes])),
      dbState: { imported: [{ sha: old.sha, path: old.path }], runs: [] },
      publishResult: '{"captures":1,"events":3,"runs":3,"plays":1}',
    });
    // Regression seam: old normalized rows would be available to the old
    // hydration implementation, but must never replace the raw bytes.
    const dbHydration = vi.fn(async () => prior.captures);
    const summary = await syncObserver(cfg, { ...deps, ...{ readImportedCaptures: dbHydration } });
    const runPayloads = [...calls.sql.matchAll(/listening_analytics\.publish_observer_run\(convert_from\(decode\('([a-f0-9]+)'/g)]
      .map((match) => JSON.parse(Buffer.from(match[1], 'hex').toString('utf8')));
    expect(runPayloads.map((run) => run.supported.length)).toEqual(expected.runs.map((run) => run.supported.length));
    expect(dbHydration).not.toHaveBeenCalled();
    expect(calls.download).toBe(2);
    expect(summary.capturesSkipped).toBe(1);
    expect(calls.sql).toBe(buildSyncSql(
      originals.map((cap) => cap.sha).sort(),
      expected.captures.filter((cap) => cap.sha !== old.sha),
      expected.runs,
    ));
  });

  it('rechecks DB state after downloads before choosing newly imported captures', async () => {
    const { captures, objects, bytesByName } = fixture(1);
    const projection = projectionOf(captures);
    mockProjectObserver.mockReturnValue(projection);
    const { deps, calls } = makeDeps({ objects, bytesByName });
    const readState = vi.fn()
      .mockResolvedValueOnce({ imported: [], runs: [] })
      .mockResolvedValueOnce({
        imported: projection.captures.map((cap) => ({ sha: cap.sha, path: cap.path })),
        runs: projection.runs,
      });
    const summary = await syncObserver(cfg, { ...deps, readDbState: readState });
    expect(readState).toHaveBeenCalledTimes(2);
    expect(summary.capturesSkipped).toBe(1);
    expect(summary.runsSkipped).toBe(1);
    expect(calls.sql).not.toContain('listening_analytics.ingest_capture(');
    expect(calls.sql).not.toContain('listening_analytics.publish_observer_run(');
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
