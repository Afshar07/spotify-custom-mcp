import postgres from 'npm:postgres@3.4.7';

import {
  BUCKET,
  CAPTURE_LIMIT_BYTES,
  SyncError,
  syncObserver,
  type IDbState,
  type IObserverSyncConfig,
  type IObserverSyncDeps,
  type IStorageObject,
  type IStoredCapture,
} from '../../../experiments/session-analytics/src/observer-sync.ts';
import { RECONSTRUCTION_VERSION } from '../../../experiments/session-analytics/src/reconstruct.ts';

/**
 * Deno Edge entry for the observer capture sync. Wires the injected I/O of
 * `observer-sync.ts` to the project's Postgres (via `npm:postgres` on the
 * built-in `SUPABASE_DB_URL`) and to authenticated Supabase Storage (for
 * bounded object downloads), exactly like the owner-run CLI but as a deployed
 * function the scheduler can invoke over HTTP.
 *
 * Auth is a one-time ticket, never a static credential: the caller sends a
 * 64-char lowercase hex token in `x-observer-token`, and this function consumes
 * a matching, unexpired row from `listening_analytics.observer_sync_tickets`
 * (created by the scheduler) before any Storage or owner work. Only POST is
 * accepted; missing/malformed tokens are rejected before any database access.
 *
 * The owner is resolved from the database as the single distinct `storage.objects`
 * owner prefix that matches `insights_readers`. A sync whose current source
 * hashes already match the latest published `observer_snapshot` run (for all
 * three inactivity windows, at `RECONSTRUCTION_VERSION`) short-circuits before
 * any download.
 *
 * Nothing sensitive is logged. Responses carry only a safe status, stage,
 * error code, and aggregate counts.
 */

type SqlClient = ReturnType<typeof postgres>;

/** The one-time token must already be a 64-char lowercase hex string. */
const TOKEN_RE = /^[a-f0-9]{64}$/;
/** A resolved owner prefix must be a canonical lowercase UUID. */
const OWNER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Source hashes are 64 lowercase hex characters. */
const SHA256_RE = /^[a-f0-9]{64}$/;

/** Never follow redirects: a redirect could point at an untrusted host. */
const REDIRECT = 'error' as const;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** The three inactivity windows published by the observer projection. */
const INACTIVITY_MINUTES = [5, 15, 30] as const;

/**
 * A POSIX regex matching only strict capture basenames under the owner prefix,
 * mirroring `CAPTURE_NAME_RE` in `observer-sync.ts` (the owner prefix is a UUID
 * and therefore free of regex metacharacters).
 */
function capturePattern(ownerId: string): string {
  return `^${ownerId}/[0-9]{8}T[0-9]{6}Z-[a-f0-9]{4}-[a-f0-9]{64}[.]ndjson$`;
}

/** Emit a JSON response body with the given status. */
function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Resolve the single owner from `storage.objects` matched to `insights_readers`. */
async function resolveOwner(sql: SqlClient): Promise<string | null> {
  const rows = await sql`
    select distinct lower(split_part(o.name, '/', 1)) as owner_prefix
    from storage.objects o
    where o.bucket_id = ${BUCKET}
      and lower(split_part(o.name, '/', 1)) in (
        select r.user_id::text from listening_analytics.insights_readers r
      )
  `;
  if (rows.length !== 1) return null;
  const prefix = (rows[0] as { owner_prefix?: unknown }).owner_prefix;
  if (typeof prefix !== 'string' || !OWNER_UUID_RE.test(prefix)) return null;
  return prefix;
}

/**
 * Read the distinct source hashes embedded in the owner's capture object names
 * (the trailing 64 hex chars of each basename), sorted ascending. Returns
 * `null` when anything is malformed, so callers fall back to a full sync.
 */
async function currentHashes(sql: SqlClient, ownerId: string): Promise<string[] | null> {
  const pattern = capturePattern(ownerId);
  const rows = await sql`
    select left(right(name, 71), 64) as sha
    from storage.objects
    where bucket_id = ${BUCKET} and name ~ ${pattern}
    order by sha
  `;
  const hashes: string[] = [];
  for (const row of rows) {
    const sha = (row as { sha?: unknown }).sha;
    if (typeof sha !== 'string' || !SHA256_RE.test(sha)) return null;
    hashes.push(sha);
  }
  return hashes;
}

/** Latest published `observer_snapshot` run per inactivity window. */
async function latestRuns(
  sql: SqlClient,
): Promise<Array<{ minutes: number; version: string; hashes: string[] }>> {
  const rows = await sql`
    select inactivity_minutes, algorithm_version, source_hashes
    from (
      select distinct on (inactivity_minutes)
        inactivity_minutes, algorithm_version, source_hashes, completed_at
      from listening_analytics.analysis_runs
      where analysis_scope = 'observer_snapshot'
      order by inactivity_minutes, completed_at desc
    ) latest
    order by inactivity_minutes
  `;
  return rows.map((row) => {
    const r = row as { inactivity_minutes?: unknown; algorithm_version?: unknown; source_hashes?: unknown };
    return {
      minutes: Number(r.inactivity_minutes),
      version: String(r.algorithm_version),
      hashes: Array.isArray(r.source_hashes) ? (r.source_hashes as string[]) : [],
    };
  });
}

/** True only when every threshold has an unchanged, current-version run. */
function canSkip(
  current: string[],
  runs: Array<{ minutes: number; version: string; hashes: string[] }>,
): boolean {
  if (runs.length !== INACTIVITY_MINUTES.length) return false;
  const byMinutes = new Map(runs.map((r) => [r.minutes, r]));
  for (const minutes of INACTIVITY_MINUTES) {
    const run = byMinutes.get(minutes);
    if (!run || run.version !== RECONSTRUCTION_VERSION) return false;
    const sorted = [...run.hashes].sort();
    if (sorted.length !== current.length || !sorted.every((h, i) => h === current[i])) return false;
  }
  return true;
}

/** Read the last summary row from a `.simple()` multi-statement result set. */
function extractSummary(results: unknown): {
  captures: number;
  events: number;
  runs: number;
  plays: number;
} {
  const sets: unknown[] = Array.isArray(results) ? (results as unknown[]) : [results];
  for (const set of sets) {
    if (!Array.isArray(set)) continue;
    for (const row of set) {
      if (!row || typeof row !== 'object') continue;
      for (const value of Object.values(row as Record<string, unknown>)) {
        if (
          value && typeof value === 'object' && !Array.isArray(value) &&
          'captures' in value && 'events' in value && 'runs' in value && 'plays' in value
        ) {
          const s = value as Record<string, unknown>;
          return {
            captures: Number(s.captures),
            events: Number(s.events),
            runs: Number(s.runs),
            plays: Number(s.plays),
          };
        }
      }
    }
  }
  throw new SyncError('Publisher did not report aggregate counts');
}

/** Read a response body as a bounded byte stream, never an unbounded buffer. */
async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) throw new SyncError('Empty capture response', true);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) throw new SyncError('Capture exceeds size limit');
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const encodePath = (key: string): string =>
  key.split('/').map(encodeURIComponent).join('/');

/** Wire the injected I/O of `observer-sync.ts` to Postgres and Storage. */
function buildDeps(sql: SqlClient, config: IObserverSyncConfig): IObserverSyncDeps {
  const base = `https://${config.projectRef}.supabase.co`;
  const auth = { apikey: config.serviceKey, Authorization: `Bearer ${config.serviceKey}` };

  return {
    async listPage(prefix: string, offset: number, limit: number): Promise<IStorageObject[]> {
      const pattern = capturePattern(config.ownerId);
      const rows = await sql`
        select name, id
        from storage.objects
        where bucket_id = ${BUCKET} and name ~ ${pattern}
        order by name
        limit ${limit} offset ${offset}
      `;
      return rows.map((row): IStorageObject => {
        const r = row as { name?: unknown; id?: unknown };
        return {
          name: typeof r.name === 'string' ? r.name : '',
          id: r.id == null ? null : String(r.id),
        };
      });
    },

    async downloadObject(key: string, signal?: AbortSignal): Promise<Uint8Array> {
      let response: Response;
      const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
      const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
      try {
        response = await fetch(`${base}/storage/v1/object/${BUCKET}/${encodePath(key)}`, {
          headers: auth,
          redirect: REDIRECT,
          signal: combinedSignal,
        });
      } catch {
        throw new SyncError('Supabase connection failed', true);
      }
      if (!response.ok) throw new SyncError('Supabase download failed', true);
      return readBounded(response, CAPTURE_LIMIT_BYTES);
    },

    async readDbState(): Promise<IDbState> {
      const rows = await sql`
        select json_build_object(
          'imported', coalesce((select json_agg(json_build_object('sha', sha256, 'path', object_path) order by sha256)
            from listening_analytics.source_files where source_format='observer_ndjson'), '[]'::json),
          'runs', coalesce((select json_agg(json_build_object('runId', run_id, 'hashes', source_hashes, 'minutes', inactivity_minutes, 'version', algorithm_version) order by inactivity_minutes)
            from (select distinct on (inactivity_minutes) run_id, source_hashes, inactivity_minutes, algorithm_version
              from listening_analytics.analysis_runs where analysis_scope='observer_snapshot'
              order by inactivity_minutes, completed_at desc) latest), '[]'::json)
        ) as state
      `;
      const parsed = (rows[0] as { state?: { imported?: unknown; runs?: unknown } } | undefined)?.state ?? {
        imported: [],
        runs: [],
      };
      const asRows = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
      return {
        imported: asRows<{ sha: string; path: string }>(parsed.imported).map((x) => ({ sha: x.sha, path: x.path })),
        runs: asRows<{ runId: string; hashes: string[]; minutes?: number; version?: string }>(parsed.runs).map((x) => ({
          runId: x.runId,
          hashes: x.hashes,
          ...(x.minutes !== undefined ? { minutes: Number(x.minutes) } : {}),
          ...(x.version !== undefined ? { version: String(x.version) } : {}),
        })),
      };
    },

    async readImportedCaptures(shas: readonly string[]): Promise<IStoredCapture[]> {
      if (shas.length === 0) return [];
      const shaList = [...shas];
      const rows = await sql`
        select coalesce(json_agg(row_to_json(c) order by c.sha), '[]'::json) as captures
        from (
          select
            sf.sha256 as sha,
            sf.object_path as path,
            json_build_object(
              'session_id', s.session_id,
              'contract_version', s.contract_version,
              'started_at', s.started_at,
              'started_at_source', s.started_at_source,
              'zone_id', s.zone_id,
              'ended_at', s.ended_at,
              'ended_at_source', s.ended_at_source,
              'end_reason', s.end_reason,
              'declared_event_count', s.declared_event_count,
              'observer_version', s.observer_version,
              'observer_build', s.observer_build,
              'device_manufacturer', s.device_manufacturer,
              'device_model', s.device_model,
              'android_release', s.android_release,
              'android_sdk', s.android_sdk,
              'duration_unit', s.duration_unit,
              'position_unit', s.position_unit
            ) as session,
            coalesce((
              select json_agg(json_build_object(
                'seq', e.seq,
                'event_type', e.event_type,
                'received_at', e.received_at,
                'received_at_source', e.received_at_source,
                'posted_at', e.posted_at,
                'posted_at_source_ms', e.posted_at_source_ms,
                'delivery_latency_ms', e.delivery_latency_ms,
                'spotify_uri', e.spotify_uri,
                'item_name', e.item_name,
                'creator_name', e.creator_name,
                'collection_name', e.collection_name,
                'item_duration_ms', e.item_duration_ms,
                'is_playing', e.is_playing,
                'position_ms', e.position_ms
              ) order by e.seq)
              from listening_analytics.observer_events e
              where e.session_id = s.session_id
            ), '[]'::json) as events
          from listening_analytics.source_files sf
          join listening_analytics.observer_sessions s on s.source_id = sf.source_id
          where sf.source_format = 'observer_ndjson'
            and sf.sha256 = any(${shaList}::text[])
        ) c
      `;
      const captures = (rows[0] as { captures?: unknown } | undefined)?.captures;
      if (!Array.isArray(captures)) throw new SyncError('Invalid stored captures response');
      return captures as IStoredCapture[];
    },

    async publish(sqlText: string): Promise<string> {
      const results = (await sql.unsafe(sqlText).simple()) as unknown;
      return JSON.stringify(extractSummary(results));
    },
  };
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return jsonResponse(405, { status: 'error', code: 'method_not_allowed' });
  }

  const token = req.headers.get('x-observer-token');
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
    return jsonResponse(401, { status: 'error', code: 'invalid_credentials' });
  }

  const dbUrl = Deno.env.get('SUPABASE_DB_URL');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!dbUrl || !supabaseUrl || !serviceKey) {
    return jsonResponse(500, { status: 'error', code: 'misconfigured' });
  }

  let projectRef: string;
  try {
    projectRef = new URL(supabaseUrl).hostname.split('.')[0];
  } catch {
    return jsonResponse(500, { status: 'error', code: 'misconfigured' });
  }

  const sql = postgres(dbUrl, { max: 1, prepare: false, onnotice: () => {} });
  let stage = 'ticket';
  try {
    // Consume the one-time ticket before any Storage or owner work. The token
    // is a bound parameter; the `::text` cast disambiguates pgcrypto's
    // overloaded digest(text, text) / digest(bytea, text).
    const accepted = await sql`
      delete from listening_analytics.observer_sync_tickets
      where digest = encode(extensions.digest(${token}::text, 'sha256'), 'hex')
        and expires_at > clock_timestamp()
      returning true as accepted
    `;
    if (accepted.length === 0) {
      return jsonResponse(401, { status: 'error', code: 'invalid_credentials' });
    }

    stage = 'owner';
    const ownerId = await resolveOwner(sql);
    if (ownerId === null) {
      return jsonResponse(409, { status: 'error', code: 'owner_not_resolved' });
    }

    // Skip downloads entirely when nothing changed since the last published run.
    stage = 'inventory';
    const [current, runs] = await Promise.all([
      currentHashes(sql, ownerId),
      latestRuns(sql),
    ]);
    if (current !== null && canSkip(current, runs)) {
      return jsonResponse(200, {
        status: 'ok',
        stage: 'unchanged',
        captures: current.length,
        capturesIngested: 0,
        eventsIngested: 0,
        capturesSkipped: current.length,
        runs: INACTIVITY_MINUTES.length,
        runsPublished: 0,
        playsPublished: 0,
        runsSkipped: INACTIVITY_MINUTES.length,
      });
    }

    const config: IObserverSyncConfig = { projectRef, serviceKey, ownerId };
    stage = 'sync';
    const summary = await syncObserver(config, buildDeps(sql, config));
    return jsonResponse(200, { status: 'ok', stage: 'complete', ...summary });
  } catch (error) {
    const code = error instanceof SyncError ? 'sync_failed' : 'internal_error';
    const reason = error instanceof SyncError ? error.message :
      error instanceof postgres.PostgresError ? error.code : 'runtime';
    return jsonResponse(500, { status: 'error', stage, code, reason });
  } finally {
    try {
      await sql.end();
    } catch {
      /* Ignore teardown failures. */
    }
  }
}

Deno.serve(handler);
