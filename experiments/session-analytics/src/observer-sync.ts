import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { projectObserver, safeObserverProjectionReason } from './observer-projection.ts';
import { RECONSTRUCTION_VERSION } from './reconstruct.ts';

/**
 * Deterministic sync of private Observer captures from Supabase Storage into
 * the `listening_analytics` schema. This module never talks to the network or
 * the database directly: I/O is injected through {@link IObserverSyncDeps} so
 * the whole flow is testable with fakes. It reads prior database state before
 * downloading Storage objects, skips downloading only when current runs cover
 * the exact source set, and otherwise downloads the original bytes with bounded
 * concurrency. It publishes only new work through `ingest_capture` /
 * `publish_observer_run`.
 *
 * Everything fails closed: no partial writes, no secrets or private rows in
 * logs, and any listing/digest/provenance inconsistency aborts the sync. The
 * regression guard runs inside the publish transaction under an advisory lock,
 * so a source that disappears from Storage is never silently dropped.
 */

export const BUCKET = 'observer-captures';
export const SOURCE_FORMAT = 'observer_ndjson';
/** Per-object download bound (matches the Python runner's capture limit). */
export const CAPTURE_LIMIT_BYTES = 32 * 1024 * 1024;
/** Whole-sync download bound so a full rebuild cannot exhaust memory. */
export const TOTAL_DOWNLOAD_LIMIT_BYTES = 512 * 1024 * 1024;
/** Default worker-pool concurrency for parallel Storage object downloads. */
export const DEFAULT_DOWNLOAD_CONCURRENCY = 8;
/** The three inactivity windows published by the observer projection. */
export const INACTIVITY_MINUTES = [5, 15, 30] as const;
export const LIST_PAGE_LIMIT = 100;
export const LIST_MAX_OFFSET = 100_000;
/** Fixed Postgres advisory-xact lock key; any concurrent sync serializes on it. */
export const SYNC_LOCK_KEY = 824_011_933;
/** Bounded attempts for each retryable phase (listing/download/db state/publish). */
export const MAX_SYNC_ATTEMPTS = 3;

const PROJECT_REF_RE = /^[a-z0-9]{20}$/;
const OWNER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
/**
 * The observer uploads `<utc>-<hex>-<sha256>.ndjson` under the owner folder.
 * Anything else in the listing is ignored; a capture-shaped name whose digest
 * disagrees with its bytes is rejected.
 */
const CAPTURE_NAME_RE = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{1,16}-[a-f0-9]{64}\.ndjson$/;

/** Error that distinguishes transient (retryable) from fatal conditions. */
export class SyncError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'SyncError';
    this.retryable = retryable;
  }
}

export interface IObserverSyncConfig {
  /** Supabase project reference (`<ref>.supabase.co` host). */
  projectRef: string;
  /** Supabase service-role key (secret). */
  serviceKey: string;
  /** Fixed owner UUID whose `owner/<uuid>` Storage folder is synced. */
  ownerId: string;
}

/** One Storage listing row, normalized to `{ name, id }`. */
export interface IStorageObject {
  name: string;
  id: string | null;
}

export interface IDbState {
  /** Imported observer sources: sha and the Storage object path. */
  imported: { sha: string; path: string }[];
  /** The latest published `observer_snapshot` run per inactivity window. */
  runs: { runId: string; hashes: string[]; minutes?: number; version?: string }[];
}

export interface IObserverSyncDeps {
  /** List one page of capture objects under a prefix (basenames). */
  listPage(prefix: string, offset: number, limit: number): Promise<IStorageObject[]>;
  /** Download one object's bytes (bounded by the caller). */
  downloadObject(key: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Read the prior imported sources and the latest published runs. */
  readDbState(): Promise<IDbState>;
  /** Run the publish SQL script; returns the aggregate summary line. */
  publish(sql: string): Promise<string>;
  /** Optional bounded publisher for runtimes where a full hex SQL script is too large. */
  publishPlan?(hashes: string[], captures: IProjectedCapture[], runs: IProjectedRun[]): Promise<IObserverPublishCounts>;
}

/**
 * The fields this module actually reads from a projected capture. `session`
 * and `events` are opaque payloads forwarded verbatim to `ingest_capture`.
 */
export type IProjectedCapture = {
  path: string;
  sha: string;
  session: unknown;
  events: unknown;
};
/** The fields this module reads from a projected run; the whole run is forwarded. */
export type IProjectedRun = { runId: string; hashes: string[] };
export type IObserverProjection = { captures: IProjectedCapture[]; runs: IProjectedRun[] };

export interface ISyncSummary {
  captures: number;
  capturesIngested: number;
  eventsIngested: number;
  capturesSkipped: number;
  runs: number;
  runsPublished: number;
  playsPublished: number;
  runsSkipped: number;
}

export interface IDownloaded {
  path: string;
  name: string;
  bytes: Uint8Array;
  hash: string;
}

export interface IDownloadAllOptions {
  concurrency?: number;
  maxTotalBytes?: number;
}

function extractHashFromName(name: string): string {
  return name.slice(0, -'.ndjson'.length).slice(-64);
}

function expectedRunId(minutes: number, sortedHashes: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([RECONSTRUCTION_VERSION, minutes, sortedHashes]))
    .digest('hex');
}

function canSkipRuns(sortedHashes: readonly string[], existingRuns: IDbState['runs']): boolean {
  for (const minutes of INACTIVITY_MINUTES) {
    const targetId = expectedRunId(minutes, sortedHashes);
    const matched = existingRuns.some((run) => {
      if (run.runId !== targetId) return false;
      if (run.version !== undefined && run.version !== RECONSTRUCTION_VERSION) return false;
      if (run.minutes !== undefined && run.minutes !== minutes) return false;
      const runHashes = [...run.hashes].sort();
      return (
        runHashes.length === sortedHashes.length &&
        runHashes.every((h, idx) => h === sortedHashes[idx])
      );
    });
    if (!matched) return false;
  }
  return true;
}

/** Validate the fixed, owner-scoped configuration before any I/O. */
export function validateConfig(config: IObserverSyncConfig): void {
  if (!PROJECT_REF_RE.test(config.projectRef)) throw new SyncError('Invalid Supabase project reference');
  if (typeof config.serviceKey !== 'string' || config.serviceKey.length === 0) {
    throw new SyncError('Missing Supabase service key');
  }
  if (!OWNER_UUID_RE.test(config.ownerId)) throw new SyncError('Invalid observer owner id');
}

/**
 * Reduce a listing row to a strictly validated capture basename, or `null`
 * when it is not a capture (a stray file, nested path, or folder). The Storage
 * API may return the prefix or only the basename, so accept both forms.
 */
export function normalizeListedName(row: IStorageObject, ownerId: string): string | null {
  if (typeof row.name !== 'string') return null;
  const prefix = `${ownerId}/`;
  const basename = row.name.startsWith(prefix) ? row.name.slice(prefix.length) : row.name;
  return CAPTURE_NAME_RE.test(basename) ? basename : null;
}

/** Choose which captures to ingest, skipping already-imported same-path sources. */
export function planCaptureIngest(
  captures: IProjectedCapture[],
  imported: IDbState['imported'],
): { toIngest: IProjectedCapture[]; skipped: number } {
  const pathBySha = new Map(imported.map((x) => [x.sha, x.path]));
  const toIngest: IProjectedCapture[] = [];
  let skipped = 0;
  for (const capture of captures) {
    if (!SHA256_RE.test(capture.sha)) throw new SyncError('Invalid capture digest from projection');
    const existing = pathBySha.get(capture.sha);
    if (existing === undefined) {
      toIngest.push(capture);
      continue;
    }
    // Prior normalization may differ, so never re-import an already-present
    // digest; only reuse it when the Storage path is the same one we verified.
    if (existing !== capture.path) throw new SyncError('Capture digest already imported under a different path');
    skipped += 1;
  }
  return { toIngest, skipped };
}

/** Choose which runs to publish, skipping runs whose content id is already stored. */
export function planRunPublish(
  runs: IProjectedRun[],
  existingRuns: IDbState['runs'],
): { toPublish: IProjectedRun[]; skipped: number } {
  const existingIds = new Set(existingRuns.map((r) => r.runId));
  const toPublish: IProjectedRun[] = [];
  let skipped = 0;
  for (const run of runs) {
    if (!SHA256_RE.test(run.runId)) throw new SyncError('Invalid run id from projection');
    if (existingIds.has(run.runId)) {
      skipped += 1;
      continue;
    }
    toPublish.push(run);
  }
  return { toPublish, skipped };
}

/** Hex-encode a JSON payload so it can be embedded in SQL without quoting risk. */
export function jsonToHex(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('hex');
}

/**
 * Build the single-transaction publish script. JSON payloads are hex-encoded
 * and decoded inside the database, never passed as process arguments.
 *
 * The script acquires an advisory lock, then — before any insert — asserts
 * that every previously imported observer source hash is still present in
 * `newHashes`. This closes the check-then-act race from an earlier read and
 * rejects a regression (a source deleted from Storage) even when the folder is
 * empty. The final statement returns one aggregate-count summary row.
 */
export function buildSyncSql(
  newHashes: readonly string[],
  toIngest: IProjectedCapture[],
  toPublish: IProjectedRun[],
): string {
  const lines: string[] = [
    'begin;',
    `select pg_advisory_xact_lock(${SYNC_LOCK_KEY});`,
    'create temp table _observer_sync_hashes(hash text not null) on commit drop;',
    `insert into _observer_sync_hashes(hash) select value from ` +
      `jsonb_array_elements_text(convert_from(decode('${jsonToHex(newHashes)}','hex'),'UTF8')::jsonb) as h(value);`,
    'do $guard$ begin',
    "  if exists (select 1 from listening_analytics.source_files s where s.source_format = 'observer_ndjson'",
    '      and not exists (select 1 from _observer_sync_hashes h where h.hash = s.sha256)) then',
    "    raise exception 'Observer source regression: a previously imported source is missing';",
    '  end if;',
    'end $guard$;',
    'create temp table _observer_sync_results(kind text not null, n bigint not null) on commit drop;',
  ];
  const call = (fn: 'ingest_capture' | 'publish_observer_run', payload: unknown) =>
    `insert into _observer_sync_results select '${fn === 'ingest_capture' ? 'capture' : 'run'}', ` +
    `listening_analytics.${fn}(convert_from(decode('${jsonToHex(payload)}','hex'),'UTF8')::jsonb);`;
  for (const capture of toIngest) lines.push(call('ingest_capture', capture));
  for (const run of toPublish) lines.push(call('publish_observer_run', run));
  lines.push(
    'select json_build_object(',
    `  'captures', (select count(*) from _observer_sync_results where kind='capture'),`,
    `  'events', (select coalesce(sum(n),0) from _observer_sync_results where kind='capture'),`,
    `  'runs', (select count(*) from _observer_sync_results where kind='run'),`,
    `  'plays', (select coalesce(sum(n),0) from _observer_sync_results where kind='run')`,
    ');',
    'commit;',
  );
  return lines.join('\n');
}

/** Parse the single summary JSON line from the publisher output, ignoring blanks. */
export function parsePublishOutput(out: string): { captures: number; events: number; runs: number; plays: number } {
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        parsed && typeof parsed === 'object' &&
        'captures' in parsed && 'events' in parsed && 'runs' in parsed && 'plays' in parsed
      ) {
        return {
          captures: Number(parsed.captures),
          events: Number(parsed.events),
          runs: Number(parsed.runs),
          plays: Number(parsed.plays),
        };
      }
    } catch {
      /* Not the summary line; keep scanning. */
    }
  }
  throw new SyncError('Publisher did not report aggregate counts');
}

export interface IObserverPublishCounts {
  captures: number;
  events: number;
  runs: number;
  plays: number;
}

export type IObserverPublishQuery = (
  statement: string,
  parameters: (string | number)[],
) => Promise<readonly Record<string, unknown>[]>;

/** The caller must pass a query function bound to one transaction. Each JSON
 * payload travels in its own bound text parameter, so the Edge runtime never
 * builds the full hex SQL script. PostgreSQL still serializes writers with the
 * very same advisory transaction lock and validates the full source inventory
 * before ingesting anything. The text cast avoids a driver's second JSON encoding. */
export async function publishObserverPlanInTransaction(
  query: IObserverPublishQuery,
  hashes: string[],
  captures: IProjectedCapture[],
  runs: IProjectedRun[],
): Promise<IObserverPublishCounts> {
  await query('select pg_advisory_xact_lock($1::bigint)', [SYNC_LOCK_KEY]);
  const guard = await query(
    "select exists (select 1 from listening_analytics.source_files s where s.source_format = 'observer_ndjson' and not exists (select 1 from jsonb_array_elements_text($1::text::jsonb) as h(hash) where h.hash = s.sha256)) as missing",
    [JSON.stringify(hashes)],
  );
  if (guard[0]?.missing !== false) throw new SyncError('Observer source regression: a previously imported source is missing');

  const count = (rows: readonly Record<string, unknown>[]): number => {
    const n = Number(rows[0]?.n);
    if (!Number.isSafeInteger(n) || n < 0 || rows[0]?.n == null) {
      throw new SyncError('Publisher did not report aggregate counts');
    }
    return n;
  };
  let events = 0;
  let plays = 0;
  for (const capture of captures) {
    events += count(await query(
      'select listening_analytics.ingest_capture($1::text::jsonb) as n', [JSON.stringify(capture)],
    ));
  }
  for (const run of runs) {
    plays += count(await query(
      'select listening_analytics.publish_observer_run($1::text::jsonb) as n', [JSON.stringify(run)],
    ));
  }
  return { captures: captures.length, events, runs: runs.length, plays };
}

async function publishPlan(
  deps: IObserverSyncDeps,
  hashes: string[],
  captures: IProjectedCapture[],
  runs: IProjectedRun[],
): Promise<IObserverPublishCounts> {
  if (deps.publishPlan) return withRetry(() => deps.publishPlan!(hashes, captures, runs), MAX_SYNC_ATTEMPTS);
  const sql = buildSyncSql(hashes, captures, runs);
  const out = await withRetry(() => deps.publish(sql), MAX_SYNC_ATTEMPTS);
  return parsePublishOutput(out);
}

async function listAll(deps: IObserverSyncDeps, ownerId: string): Promise<string[]> {
  const prefix = `${ownerId}/`;
  const names = new Set<string>();
  let offset = 0;
  for (;;) {
    const page = await deps.listPage(prefix, offset, LIST_PAGE_LIMIT);
    if (!Array.isArray(page) || page.length > LIST_PAGE_LIMIT) {
      throw new SyncError('Invalid capture listing response');
    }
    for (const row of page) {
      const name = normalizeListedName(row, ownerId);
      if (name === null) continue;
      if (row.id === null) throw new SyncError('Unexpected capture folder');
      if (names.has(name)) throw new SyncError('Capture listing changed during pagination', true);
      names.add(name);
    }
    if (page.length < LIST_PAGE_LIMIT) break;
    offset += page.length;
    if (offset > LIST_MAX_OFFSET) throw new SyncError('Capture listing exceeds safety limit');
  }
  return [...names].sort();
}

/**
 * Download the requested capture objects using a bounded-concurrency worker
 * pool (default concurrency 8), enforcing per-capture and cumulative byte
 * limits and filename SHA-256 verification. Aborts remaining work immediately
 * on limit overflow or error, and returns results in exact sorted name order.
 */
export async function downloadAll(
  deps: Pick<IObserverSyncDeps, 'downloadObject'>,
  ownerId: string,
  names: readonly string[],
  options: IDownloadAllOptions = {},
): Promise<IDownloaded[]> {
  const sortedNames = [...names].sort();
  if (sortedNames.length === 0) return [];

  const concurrency = options.concurrency ?? DEFAULT_DOWNLOAD_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new SyncError('Invalid download concurrency');
  }
  const maxTotalBytes = options.maxTotalBytes ?? TOTAL_DOWNLOAD_LIMIT_BYTES;
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) {
    throw new SyncError('Invalid download byte limit');
  }

  const workerCount = Math.min(concurrency, sortedNames.length);
  const results: IDownloaded[] = new Array(sortedNames.length);
  const controller = new AbortController();
  let nextIndex = 0;
  let totalBytes = 0;
  let aborted = false;
  let rejectAbort!: (err: unknown) => void;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  // Attach a no-op catch handler so late aborts never trigger unhandledRejection.
  abortPromise.catch(() => {});

  const failFast = (err: unknown): void => {
    if (aborted) return;
    aborted = true;
    controller.abort();
    rejectAbort(err);
  };

  const worker = async (): Promise<void> => {
    while (!aborted) {
      const index = nextIndex;
      if (index >= sortedNames.length) return;
      nextIndex += 1;

      const name = sortedNames[index];
      const path = `${ownerId}/${name}`;
      let bytes: Uint8Array;
      try {
        bytes = await deps.downloadObject(path, controller.signal);
      } catch (err) {
        failFast(err);
        return;
      }
      if (aborted) return;

      if (bytes.length > CAPTURE_LIMIT_BYTES) {
        failFast(new SyncError('Capture exceeds size limit'));
        return;
      }
      totalBytes += bytes.length;
      if (totalBytes > maxTotalBytes) {
        failFast(new SyncError('Capture set exceeds download limit'));
        return;
      }
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (extractHashFromName(name) !== hash) {
        failFast(new SyncError('Capture digest does not match its object name'));
        return;
      }
      results[index] = { path, name, bytes, hash };
    }
  };

  const workersPromise = Promise.all(Array.from({ length: workerCount }, () => worker()));
  await Promise.race([workersPromise, abortPromise]);
  return results;
}

async function withRetry<T>(fn: () => Promise<T>, attempts: number): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const retryable = error instanceof SyncError && error.retryable;
      if (!retryable || attempt + 1 >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

/**
 * Run one sync. Reads prior database state before downloading Storage objects,
 * verifies listing stability and source provenance, avoids downloads when runs
 * are already complete, and uses original evidence for any reconstruction.
 * Only new work is published. The regression guard runs in the publish
 * transaction even when there is no new work to write, so a previously imported
 * source that vanished is caught.
 */
export async function syncObserver(
  config: IObserverSyncConfig,
  deps: IObserverSyncDeps,
  options: { concurrency?: number } = {},
): Promise<ISyncSummary> {
  validateConfig(config);
  const ownerId = config.ownerId;
  const concurrency = options.concurrency ?? DEFAULT_DOWNLOAD_CONCURRENCY;

  // Phase 1: read prior database state before any Storage downloads.
  const initialDbState = await withRetry(() => deps.readDbState(), MAX_SYNC_ATTEMPTS);
  const importedPathBySha = new Map<string, string>();
  for (const row of initialDbState.imported) {
    if (!SHA256_RE.test(row.sha)) throw new SyncError('Invalid capture digest in database state');
    importedPathBySha.set(row.sha, row.path);
  }

  // Phase 2: stable listing + bounded download. A listing that
  // changed under us is retried; a path conflict, missing source, or
  // verified-but-inconsistent object aborts immediately.
  const acquired = await withRetry(async () => {
    const first = await listAll(deps, ownerId);

    if (first.length === 0) {
      const second = await listAll(deps, ownerId);
      if (first.join('\n') !== second.join('\n')) {
        throw new SyncError('Capture listing changed during sync', true);
      }
      return {
        sortedHashes: [] as string[],
        unchanged: false,
        downloaded: [] as IDownloaded[],
      };
    }

    const listedPathBySha = new Map<string, string>();
    const unimportedNames: string[] = [];

    for (const name of first) {
      const path = `${ownerId}/${name}`;
      const sha = extractHashFromName(name);
      const existingPath = importedPathBySha.get(sha);
      if (existingPath !== undefined) {
        if (existingPath !== path) {
          throw new SyncError('Capture digest already imported under a different path');
        }
      } else {
        unimportedNames.push(name);
      }
      const previousPath = listedPathBySha.get(sha);
      if (previousPath !== undefined && previousPath !== path) {
        throw new SyncError('Capture digest listed under different paths');
      }
      listedPathBySha.set(sha, path);
    }

    for (const [sha, expectedPath] of importedPathBySha) {
      const listedPath = listedPathBySha.get(sha);
      if (listedPath === undefined) {
        throw new SyncError('Observer source regression: a previously imported source is missing');
      }
      if (listedPath !== expectedPath) {
        throw new SyncError('Capture digest already imported under a different path');
      }
    }

    const sortedHashes = [...listedPathBySha.keys()].sort();

    // Fast path: all listed captures are already imported and every inactivity
    // window has a current-version run matching the exact sorted hash set.
    if (unimportedNames.length === 0 && canSkipRuns(sortedHashes, initialDbState.runs)) {
      const second = await listAll(deps, ownerId);
      if (first.join('\n') !== second.join('\n')) {
        throw new SyncError('Capture listing changed during sync', true);
      }
      return {
        sortedHashes,
        unchanged: true,
        downloaded: [] as IDownloaded[],
      };
    }

    // The normalized database rows deliberately do not retain raw Observer
    // broadcast fields. reconstruct() needs those fields for strong cross-
    // capture deduplication, and open captures lack an authoritative event
    // count. When a new run is required, read the full raw evidence instead
    // of reconstructing from an unprovable database representation.
    const downloaded = await downloadAll(deps, ownerId, first, { concurrency });

    const second = await listAll(deps, ownerId);
    if (first.join('\n') !== second.join('\n')) {
      throw new SyncError('Capture listing changed during sync', true);
    }

    return {
      sortedHashes,
      unchanged: false,
      downloaded,
    };
  }, MAX_SYNC_ATTEMPTS);

  // Unchanged fast path: skip projection and run only the advisory-locked
  // regression guard transaction.
  if (acquired.unchanged) {
    const summary: ISyncSummary = {
      captures: acquired.sortedHashes.length,
      capturesIngested: 0,
      eventsIngested: 0,
      capturesSkipped: acquired.sortedHashes.length,
      runs: INACTIVITY_MINUTES.length,
      runsPublished: 0,
      playsPublished: 0,
      runsSkipped: INACTIVITY_MINUTES.length,
    };
    const counts = await publishPlan(deps, acquired.sortedHashes, [], []);
    summary.capturesIngested = counts.captures;
    summary.eventsIngested = counts.events;
    summary.runsPublished = counts.runs;
    summary.playsPublished = counts.plays;
    return summary;
  }

  // Phase 3: project the original, verified bytes.
  let projection: IObserverProjection;
  if (acquired.downloaded.length === 0) {
    projection = { captures: [], runs: [] };
  } else {
    try {
      projection = projectObserver(
        acquired.downloaded.map((f) => ({ path: f.path, bytes: f.bytes })),
      ) as IObserverProjection;
    } catch (error) {
      console.warn('observer_projection_diagnostic', JSON.stringify({
        stage: 'projection', reason: safeObserverProjectionReason(error),
      }));
      throw new SyncError('Observer projection failed');
    }
  }

  if (acquired.downloaded.length > 0) {
    const hashByPath = new Map(acquired.downloaded.map((f) => [f.path, f.hash]));
    for (const capture of projection.captures) {
      if (hashByPath.get(capture.path) !== capture.sha) {
        throw new SyncError('Projection digest does not match downloaded bytes');
      }
    }
  }

  // Phase 4: reconcile against prior state and publish in one transaction.
  // The database may have changed during downloads; reconcile with a fresh snapshot.
  const dbState = await withRetry(() => deps.readDbState(), MAX_SYNC_ATTEMPTS);
  const ingestPlan = planCaptureIngest(projection.captures, dbState.imported);
  const runPlan = planRunPublish(projection.runs, dbState.runs);

  const summary: ISyncSummary = {
    captures: projection.captures.length,
    capturesIngested: 0,
    eventsIngested: 0,
    capturesSkipped: ingestPlan.skipped,
    runs: projection.runs.length,
    runsPublished: 0,
    playsPublished: 0,
    runsSkipped: runPlan.skipped,
  };

  // Run the publish transaction whenever there is new work or any previously
  // imported source, so the regression guard always sees the authoritative
  // `source_files` under the advisory lock. A truly fresh sync (empty folder,
  // empty database) needs no database round-trip.
  if (ingestPlan.toIngest.length === 0 && runPlan.toPublish.length === 0 && dbState.imported.length === 0) {
    return summary;
  }
  const counts = await publishPlan(deps, acquired.sortedHashes, ingestPlan.toIngest, runPlan.toPublish);
  summary.capturesIngested = counts.captures;
  summary.eventsIngested = counts.events;
  summary.runsPublished = counts.runs;
  summary.playsPublished = counts.plays;
  return summary;
}
