import { spawnSync } from 'node:child_process';

import {
  BUCKET,
  CAPTURE_LIMIT_BYTES,
  SyncError,
  jsonToHex,
  syncObserver,
  type IDbState,
  type IObserverSyncConfig,
  type IObserverSyncDeps,
  type IStorageObject,
  type IStoredCapture,
} from './observer-sync.ts';

/**
 * CLI entry for the observer sync. Wires the injected I/O of `observer-sync.ts`
 * to real Supabase Storage (via `fetch`) and `psql`. Run with Node 24 native
 * type stripping:
 *
 *   node --experimental-strip-types experiments/session-analytics/src/observer-sync-cli.ts
 *
 * Required environment: SUPABASE_PROJECT_REF, SUPABASE_SERVICE_KEY,
 * OBSERVER_OWNER_ID, PGHOST, PGDATABASE, PGUSER, PGPASSWORD, PGSSLROOTCERT.
 * PGSSLMODE is forced to `verify-full`. Only aggregate counts are logged; error
 * messages never include secrets or private rows.
 */

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new SyncError(`Missing ${name}`);
  return value;
}

/** Bounds for Storage metadata and object bodies (bytes). */
const METADATA_LIMIT_BYTES = 4 * 1024 * 1024;
/** Never follow redirects: a redirect could point at an untrusted host. */
const REDIRECT = 'error' as const;
const LIST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** Enforce TLS verify-full with a CA before any psql connection is attempted. */
function pgEnv(): NodeJS.ProcessEnv {
  const sslmode = process.env.PGSSLMODE ?? 'verify-full';
  if (sslmode !== 'verify-full') throw new SyncError('PGSSLMODE must be verify-full');
  if (!process.env.PGSSLROOTCERT) throw new SyncError('PGSSLROOTCERT is required for verify-full');
  return {
    ...process.env,
    PGSSLMODE: 'verify-full',
    PGGSSLMODE: 'disable',
    PGCONNECT_TIMEOUT: '10',
  };
}

/** Run `psql -X` over stdin; return stdout, discarding stderr (never logged). */
function runPsql(sql: string, options: { tuplesOnly?: boolean } = {}): string {
  const args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1'];
  if (options.tuplesOnly) args.push('-t', '-A');
  const result = spawnSync('psql', args, {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // Discard stderr: psql error text may include private rows and is never logged.
    stdio: ['pipe', 'pipe', 'ignore'],
    env: pgEnv(),
  });
  if (result.error) throw new SyncError('Unable to run psql', true);
  if (result.status !== 0) throw new SyncError('psql failed', true);
  return result.stdout ?? '';
}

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

const encodePath = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

function buildDeps(config: IObserverSyncConfig): IObserverSyncDeps {
  const base = `https://${config.projectRef}.supabase.co`;
  const auth = { apikey: config.serviceKey, Authorization: `Bearer ${config.serviceKey}` };

  async function requestJson(route: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(base + route, {
        ...init,
        redirect: REDIRECT,
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
    } catch {
      throw new SyncError('Supabase connection failed', true);
    }
    if (!response.ok) throw new SyncError('Supabase request failed', true);
    // Read the metadata body as a bounded stream, never an unbounded buffer.
    const bytes = await readBounded(response, METADATA_LIMIT_BYTES);
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw new SyncError('Invalid Supabase metadata response');
    }
  }

  return {
    async listPage(prefix, offset, limit) {
      const body = await requestJson(`/storage/v1/object/list/${BUCKET}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix, limit, offset, sortBy: { column: 'name', order: 'asc' } }),
      });
      if (!Array.isArray(body)) throw new SyncError('Invalid capture listing response');
      return (body as Array<Record<string, unknown>>).map(
        (row): IStorageObject => ({
          name: typeof row.name === 'string' ? row.name : '',
          id: row.id == null ? null : String(row.id),
        }),
      );
    },
    async downloadObject(key, signal) {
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
    async readDbState() {
      // Only the latest `observer_snapshot` run per inactivity window is needed
      // for the unchanged-run skip, so the read stays bounded regardless of how
      // many historical runs accumulate.
      const sql = [
        "select json_build_object(",
        "  'imported', coalesce((select json_agg(json_build_object('sha', sha256, 'path', object_path) order by sha256)",
        "    from listening_analytics.source_files where source_format='observer_ndjson'), '[]'::json),",
        "  'runs', coalesce((select json_agg(json_build_object('runId', run_id, 'hashes', source_hashes, 'minutes', inactivity_minutes, 'version', algorithm_version) order by inactivity_minutes)",
        "    from (select distinct on (inactivity_minutes) run_id, source_hashes, inactivity_minutes, algorithm_version",
        "      from listening_analytics.analysis_runs where analysis_scope='observer_snapshot'",
        "      order by inactivity_minutes, completed_at desc) latest), '[]'::json)",
        ");",
      ].join('\n');
      const out = runPsql(sql, { tuplesOnly: true });
      let parsed: { imported?: unknown; runs?: unknown };
      try {
        parsed = JSON.parse(out.trim()) as { imported?: unknown; runs?: unknown };
      } catch {
        throw new SyncError('Invalid database state response');
      }
      const asRows = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
      const state: IDbState = {
        imported: asRows<{ sha: string; path: string }>(parsed.imported).map((x) => ({ sha: x.sha, path: x.path })),
        runs: asRows<{ runId: string; hashes: string[]; minutes?: number; version?: string }>(parsed.runs).map((x) => ({
          runId: x.runId,
          hashes: x.hashes,
          ...(x.minutes !== undefined ? { minutes: Number(x.minutes) } : {}),
          ...(x.version !== undefined ? { version: String(x.version) } : {}),
        })),
      };
      return state;
    },
    async readImportedCaptures(shas) {
      if (shas.length === 0) return [];
      const sql = [
        "with target(sha) as (",
        `  select value from jsonb_array_elements_text(convert_from(decode('${jsonToHex(shas)}','hex'),'UTF8')::jsonb) as h(value)`,
        ")",
        "select coalesce(json_agg(row_to_json(c) order by c.sha), '[]'::json)",
        "from (",
        "  select",
        "    sf.sha256 as sha,",
        "    sf.object_path as path,",
        "    json_build_object(",
        "      'session_id', s.session_id,",
        "      'contract_version', s.contract_version,",
        "      'started_at', s.started_at,",
        "      'started_at_source', s.started_at_source,",
        "      'zone_id', s.zone_id,",
        "      'ended_at', s.ended_at,",
        "      'ended_at_source', s.ended_at_source,",
        "      'end_reason', s.end_reason,",
        "      'declared_event_count', s.declared_event_count,",
        "      'observer_version', s.observer_version,",
        "      'observer_build', s.observer_build,",
        "      'device_manufacturer', s.device_manufacturer,",
        "      'device_model', s.device_model,",
        "      'android_release', s.android_release,",
        "      'android_sdk', s.android_sdk,",
        "      'duration_unit', s.duration_unit,",
        "      'position_unit', s.position_unit",
        "    ) as session,",
        "    coalesce((",
        "      select json_agg(json_build_object(",
        "        'seq', e.seq,",
        "        'event_type', e.event_type,",
        "        'received_at', e.received_at,",
        "        'received_at_source', e.received_at_source,",
        "        'posted_at', e.posted_at,",
        "        'posted_at_source_ms', e.posted_at_source_ms,",
        "        'delivery_latency_ms', e.delivery_latency_ms,",
        "        'spotify_uri', e.spotify_uri,",
        "        'item_name', e.item_name,",
        "        'creator_name', e.creator_name,",
        "        'collection_name', e.collection_name,",
        "        'item_duration_ms', e.item_duration_ms,",
        "        'is_playing', e.is_playing,",
        "        'position_ms', e.position_ms",
        "      ) order by e.seq)",
        "      from listening_analytics.observer_events e",
        "      where e.session_id = s.session_id",
        "    ), '[]'::json) as events",
        "  from listening_analytics.source_files sf",
        "  join target t on t.sha = sf.sha256",
        "  join listening_analytics.observer_sessions s on s.source_id = sf.source_id",
        "  where sf.source_format = 'observer_ndjson'",
        ") c;",
      ].join('\n');
      const out = runPsql(sql, { tuplesOnly: true });
      let parsed: unknown;
      try {
        parsed = JSON.parse(out.trim());
      } catch {
        throw new SyncError('Invalid stored captures response');
      }
      if (!Array.isArray(parsed)) throw new SyncError('Invalid stored captures response');
      return parsed as IStoredCapture[];
    },
    async publish(sql) {
      return runPsql(sql, { tuplesOnly: true });
    },
  };
}

async function main(): Promise<void> {
  try {
    const config: IObserverSyncConfig = {
      projectRef: requireEnv('SUPABASE_PROJECT_REF'),
      serviceKey: requireEnv('SUPABASE_SERVICE_KEY'),
      ownerId: requireEnv('OBSERVER_OWNER_ID'),
    };
    const summary = await syncObserver(config, buildDeps(config));
    console.log(JSON.stringify(summary));
  } catch (error) {
    const message = error instanceof SyncError ? error.message : 'Observer sync failed';
    console.error(`observer-sync failed: ${message}`);
    process.exitCode = 1;
  }
}

void main();
