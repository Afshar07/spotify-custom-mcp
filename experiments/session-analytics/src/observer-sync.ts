import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { projectObserver } from './observer-projection.ts';

/**
 * Deterministic sync of private Observer captures from Supabase Storage into
 * the `listening_analytics` schema. This module never talks to the network or
 * the database directly: I/O is injected through {@link IObserverSyncDeps} so
 * the whole flow is testable with fakes. It reads Storage objects, projects
 * them with `projectObserver`, then publishes only the new work through the
 * existing `ingest_capture` / `publish_observer_run` admin functions.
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
  runs: { runId: string; hashes: string[] }[];
}

export interface IObserverSyncDeps {
  /** List one page of capture objects under a prefix (basenames). */
  listPage(prefix: string, offset: number, limit: number): Promise<IStorageObject[]>;
  /** Download one object's bytes (bounded by the caller). */
  downloadObject(key: string): Promise<Uint8Array>;
  /** Read the prior imported sources and the latest published runs. */
  readDbState(): Promise<IDbState>;
  /** Run the publish SQL script; returns the aggregate summary line. */
  publish(sql: string): Promise<string>;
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

interface IDownloaded {
  path: string;
  name: string;
  bytes: Uint8Array;
  hash: string;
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

async function downloadAll(
  deps: IObserverSyncDeps,
  ownerId: string,
  names: string[],
): Promise<IDownloaded[]> {
  const files: IDownloaded[] = [];
  let total = 0;
  for (const name of names) {
    const path = `${ownerId}/${name}`;
    const bytes = await deps.downloadObject(path);
    if (bytes.length > CAPTURE_LIMIT_BYTES) throw new SyncError('Capture exceeds size limit');
    total += bytes.length;
    if (total > TOTAL_DOWNLOAD_LIMIT_BYTES) throw new SyncError('Capture set exceeds download limit');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const stem = name.slice(0, -'.ndjson'.length);
    if (stem.slice(-64) !== hash) throw new SyncError('Capture digest does not match its object name');
    files.push({ path, name, bytes, hash });
  }
  return files;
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
 * Run one full sync. Reads and verifies the Storage listing, projects it,
 * reconciles against the prior database state, and publishes only new work.
 * The regression guard runs in the publish transaction even when there is no
 * new work to write, so a previously imported source that vanished is caught.
 */
export async function syncObserver(
  config: IObserverSyncConfig,
  deps: IObserverSyncDeps,
): Promise<ISyncSummary> {
  validateConfig(config);
  const ownerId = config.ownerId;

  // Phase 1: stable listing + download. A listing that changed under us is
  // retried; a verified-but-inconsistent object aborts immediately.
  const downloaded = await withRetry(async () => {
    const first = await listAll(deps, ownerId);
    const files = await downloadAll(deps, ownerId, first);
    const second = await listAll(deps, ownerId);
    if (first.join('\n') !== second.join('\n')) {
      throw new SyncError('Capture listing changed during sync', true);
    }
    return files;
  }, MAX_SYNC_ATTEMPTS);

  // Phase 2: project the verified bytes. The projection must agree with the
  // digests we computed from the downloaded bytes.
  let projection: IObserverProjection;
  if (downloaded.length === 0) {
    projection = { captures: [], runs: [] };
  } else {
    try {
      projection = projectObserver(
        downloaded.map((f) => ({ path: f.path, bytes: f.bytes })),
      ) as IObserverProjection;
    } catch {
      throw new SyncError('Observer projection failed');
    }
    const hashByPath = new Map(downloaded.map((f) => [f.path, f.hash]));
    for (const capture of projection.captures) {
      if (hashByPath.get(capture.path) !== capture.sha) {
        throw new SyncError('Projection digest does not match downloaded bytes');
      }
    }
  }

  // Phase 3: reconcile against prior state.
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

  // Phase 4: publish in one transaction. Run it whenever there is new work or
  // any previously imported source, so the regression guard always sees the
  // authoritative `source_files` under the advisory lock. A truly fresh sync
  // (empty folder, empty database) needs no database round-trip.
  if (ingestPlan.toIngest.length === 0 && runPlan.toPublish.length === 0 && dbState.imported.length === 0) {
    return summary;
  }
  const newHashes = [...new Set(downloaded.map((f) => f.hash))].sort();
  const sql = buildSyncSql(newHashes, ingestPlan.toIngest, runPlan.toPublish);
  const out = await withRetry(() => deps.publish(sql), MAX_SYNC_ATTEMPTS);
  const counts = parsePublishOutput(out);
  summary.capturesIngested = counts.captures;
  summary.eventsIngested = counts.events;
  summary.runsPublished = counts.runs;
  summary.playsPublished = counts.plays;
  return summary;
}
