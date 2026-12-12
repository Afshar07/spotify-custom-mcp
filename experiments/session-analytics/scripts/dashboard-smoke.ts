/**
 * Standalone integration smoke for the Observer dashboard read path.
 *
 * Builds one synthetic v1 Android NDJSON capture (two `playback_state_changed`
 * events for the same 22-character Spotify track id, 60 s of supported
 * listening), projects it with `projectObserver`, and prints a single
 * self-contained SQL script to stdout. That script ingests the capture,
 * publishes each reconstructed run twice (idempotency), provisions a fake owner,
 * and asserts `public.observer_dashboard(7)` reports exactly 60 000 ms of
 * estimated music, no reported (archive) music, and a 60 000 ms top track.
 *
 * This script never connects to a database and reads no real files. Run it with
 * native Node 24 and pipe stdout into a disposable, empty Supabase project after
 * applying `supabase/migrations/*.sql` in filename order:
 *
 *   node experiments/session-analytics/scripts/dashboard-smoke.ts
 */
import { createHash, randomUUID } from 'node:crypto';
import { projectObserver } from '../src/observer-projection.ts';

const TRACK_ID = '4uLU6hMCjMI75M1A2tKUQC'; // 22-character Spotify track id
const TRACK_URI = `spotify:track:${TRACK_ID}`;
const TRACK_NAME = 'Synthetic Track';
const TRACK_ARTIST = 'Synthetic Artist';
const TRACK_ALBUM = 'Synthetic Album';
const TRACK_DURATION_MS = 200_000;
const SUPPORTED_MS = 60_000;
const OWNER_ID = '00000000-0000-4000-8000-000000000001';

const encoder = new TextEncoder();

/** Lowercase hex of a byte array. */
function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** Lowercase hex of a JSON document, ready for a SQL `decode(...,'hex')` literal. */
function hexOf(value: unknown): string {
  return toHex(encoder.encode(JSON.stringify(value)));
}

function isoInstant(ms: number): string {
  return new Date(ms).toISOString();
}

/** Builds the synthetic capture and the Storage object path for it. */
function buildCapture(): { path: string; bytes: Uint8Array } {
  const firstPostedAtMs = Date.now() - 86_400_000; // previous UTC day
  const firstIso = isoInstant(firstPostedAtMs);
  const stamp =
    `${firstIso.slice(0, 10).replace(/-/g, '')}T` +
    `${firstIso.slice(11, 19).replace(/:/g, '')}Z`;
  const sessionId = `${stamp}-a1b2`;

  const header = {
    kind: 'session_header',
    schema: 'spotify.playback-event',
    schema_version: 1,
    session_id: sessionId,
    started_at: firstIso,
    started_at_ms: firstPostedAtMs,
    zone_id: 'UTC',
    app: { version_name: '0.3.0', version_code: 7 },
    device: { manufacturer: 'Google', model: 'Pixel 7', android_release: '14', sdk_int: 34 },
    spotify: { version_name: '8.9.1', version_code: 123456789 },
    assumptions: { track_duration_unit: 'ms', playback_position_unit: 'ms' },
  };

  const event = (seq: number, postedAtMs: number, positionMs: number) => {
    const receivedAtMs = postedAtMs + 500;
    return {
      kind: 'playback_event',
      schema: 'spotify.playback-event',
      schema_version: 1,
      session_id: sessionId,
      seq,
      type: 'playback_state_changed',
      received_at: isoInstant(receivedAtMs),
      received_at_ms: receivedAtMs,
      posted_at_ms: postedAtMs,
      delivery_latency_ms: 500,
      track: {
        uri: TRACK_URI,
        name: TRACK_NAME,
        artist: TRACK_ARTIST,
        album: TRACK_ALBUM,
        duration_ms: TRACK_DURATION_MS,
      },
      playback: { is_playing: true, position_ms: positionMs },
      raw: {
        album: TRACK_ALBUM,
        artist: TRACK_ARTIST,
        id: TRACK_URI,
        length: String(TRACK_DURATION_MS),
        playbackPosition: String(positionMs),
        playing: 'true',
        timeSent: String(postedAtMs),
        track: TRACK_NAME,
      },
    };
  };

  const end = {
    kind: 'session_end',
    schema: 'spotify.playback-event',
    schema_version: 1,
    session_id: sessionId,
    ended_at: isoInstant(firstPostedAtMs + SUPPORTED_MS + 500),
    ended_at_ms: firstPostedAtMs + SUPPORTED_MS + 500,
    event_count: 2,
    reason: 'user_clear',
  };

  const text =
    [header, event(1, firstPostedAtMs, 0), event(2, firstPostedAtMs + SUPPORTED_MS, SUPPORTED_MS), end]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n';
  const bytes = encoder.encode(text);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const path = `${randomUUID()}/${sessionId}-${sha256}.ndjson`;

  return { path, bytes };
}

const { path, bytes } = buildCapture();
const projected = projectObserver([{ path, bytes }]);

if (!Array.isArray(projected.captures) || projected.captures.length === 0) {
  throw new Error('projectObserver returned no capture documents');
}
if (!Array.isArray(projected.runs) || projected.runs.length === 0) {
  throw new Error('projectObserver returned no run documents');
}

const sql: string[] = [];
sql.push('-- Dashboard smoke: ingest one synthetic Observer capture, publish each run');
sql.push('-- twice (idempotency), then assert public.observer_dashboard(7) reports');
sql.push('-- exactly 60000 ms of estimated music, no reported music, and a 60000 ms');
sql.push('-- top track. Run on a disposable, empty Supabase project after applying');
sql.push('-- supabase/migrations/*.sql in filename order.');
sql.push('begin;');
sql.push('');
sql.push('do $$');
sql.push('begin');
sql.push('  if exists (select 1 from listening_analytics.source_files)');
sql.push('     or exists (select 1 from listening_analytics.analysis_runs) then');
sql.push("    raise exception 'Dashboard smoke requires an empty database';");
sql.push('  end if;');
sql.push('end $$;');
sql.push('');
sql.push('-- Ingest the synthetic capture as the owner role.');
for (const capture of projected.captures) {
  sql.push(`select listening_analytics.ingest_capture(convert_from(decode('${hexOf(capture)}','hex'),'UTF8')::jsonb);`);
}
sql.push('');
sql.push('-- Publish each reconstructed run twice to prove idempotent writes.');
for (const run of projected.runs) {
  const encoded = hexOf(run);
  sql.push(`select listening_analytics.publish_observer_run(convert_from(decode('${encoded}','hex'),'UTF8')::jsonb);`);
  sql.push(`select listening_analytics.publish_observer_run(convert_from(decode('${encoded}','hex'),'UTF8')::jsonb);`);
}
sql.push('');
sql.push('-- Provision a fake owner allowed to read the dashboard.');
sql.push(`insert into auth.users(id) values ('${OWNER_ID}');`);
sql.push(`insert into listening_analytics.insights_readers(user_id) values ('${OWNER_ID}');`);
sql.push('');
sql.push('set local role authenticated;');
sql.push(`select set_config('request.jwt.claim.sub', '${OWNER_ID}', true);`);
sql.push('');
sql.push('do $$');
sql.push('declare');
sql.push('  d jsonb := public.observer_dashboard(7);');
sql.push("  est bigint := coalesce((select sum((x->>'musicEstimatedMs')::bigint) from jsonb_array_elements(d->'daily') x), 0);");
sql.push("  rep bigint := coalesce((select sum((x->>'musicReportedMs')::bigint) from jsonb_array_elements(d->'daily') x), 0);");
sql.push("  top bigint := coalesce((d #> '{topTracks,0,estimatedMs}')::bigint, -1);");
sql.push('begin');
sql.push('  if est is distinct from 60000::bigint then');
sql.push("    raise exception 'Dashboard smoke: musicEstimatedMs sum = %, expected 60000', est;");
sql.push('  end if;');
sql.push('  if rep is distinct from 0::bigint then');
sql.push("    raise exception 'Dashboard smoke: musicReportedMs sum = %, expected 0', rep;");
sql.push('  end if;');
sql.push('  if top is distinct from 60000::bigint then');
sql.push("    raise exception 'Dashboard smoke: topTracks[0].estimatedMs = %, expected 60000', top;");
sql.push('  end if;');
sql.push('end $$;');
sql.push('');
sql.push('reset role;');
sql.push('rollback;');

process.stdout.write(`${sql.join('\n')}\n`);
