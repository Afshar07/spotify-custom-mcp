import postgres from 'npm:postgres@3.4.7';
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@6.2.12';
import { AUDIENCE, ISSUER, permittedWorkflow } from './github-identity.ts';
import {
  AUTO_PROFILE_PREFIX, PROFILE_MANIFEST_NAME, PROFILE_MAX_BYTES, parseProfileManifest,
  snapshotKey, validateProfileCoverage, type ProfileManifest, type RefreshSnapshot,
} from '../../../src/recommendation/v3/refresh-contract.ts';

const jwks = createRemoteJWKSet(new URL(ISSUER + '/.well-known/jwks'));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type SQL = ReturnType<typeof postgres>;
type Source = { owner: string; sourceId: string; archiveDigest: string; runId: string; identityDigest: string; sources: number };
const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const pageSize = 10000;
class Rejected extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers });
}
async function authorize(req: Request): Promise<boolean> {
  const header = req.headers.get('authorization');
  if (!header || !/^Bearer [A-Za-z0-9_.-]{1,8192}$/.test(header)) return false;
  try {
    const { payload } = await jwtVerify(header.slice(7), jwks, {
      issuer: ISSUER, audience: AUDIENCE, algorithms: ['RS256'], maxTokenAge: '10m',
      requiredClaims: ['iat', 'exp', 'sub'], clockTolerance: 10,
    });
    return permittedWorkflow(payload);
  } catch { return false; }
}
async function sources(sql: SQL): Promise<Source> {
  const owners = await sql`
    select distinct split_part(name, '/', 1) as owner from storage.objects
    where bucket_id = 'observer-captures' and split_part(name, '/', 1) in
      (select user_id::text from listening_analytics.insights_readers)`;
  if (owners.length !== 1 || !uuid.test(String(owners[0].owner))) throw new Rejected(409, 'owner_not_resolved');
  const owner = String(owners[0].owner);
  const archive = await sql`
    select s.source_id::text as id, s.sha256 as digest
    from listening_analytics.source_files s join listening_analytics.archive_imports a using (source_id)
    where s.bucket = 'streaming-history' and a.completed_at is not null and split_part(s.object_path, '/', 1) = ${owner}
    order by a.completed_at desc, s.source_id desc limit 1`;
  const run = await sql`
    select run_id, cardinality(source_hashes) as sources,
      (select array_agg(h order by h) from unnest(source_hashes) h) =
      (select array_agg(sha256 order by sha256) from listening_analytics.source_files
          where bucket='observer-captures' and split_part(object_path, '/', 1)=${owner}) as complete
    from listening_analytics.analysis_runs where analysis_scope='observer_snapshot' and inactivity_minutes=15
    order by completed_at desc, run_id desc limit 1`;
  if (archive.length !== 1 || run.length !== 1 || run[0].complete !== true) throw new Rejected(409, 'source_snapshot_unavailable');
  const [identity] = await sql`
    select encode(sha256(convert_to('recording-v1:' || coalesce(string_agg(
      spotify_uri || ':' || isrc || ':' || duration_ms::text, ',' order by spotify_uri), ''),'UTF8')),'hex') as digest
    from listening_analytics.recording_metadata`;
  const source = { owner, identityDigest: String(identity?.digest), sourceId: String(archive[0].id), archiveDigest: String(archive[0].digest), runId: String(run[0].run_id), sources: Number(run[0].sources) };
  if (!/^[a-f0-9]{64}:[a-f0-9]{64}:[a-f0-9]{64}$/.test(snapshotKey(source)) || !Number.isSafeInteger(source.sources) || source.sources < 1) {
    throw new Rejected(409, 'source_snapshot_invalid');
  }
  return source;
}
async function snapshot(sql: SQL, s: Source): Promise<RefreshSnapshot> {
  const rows = await sql`
    select 'archive' as kind, count(*) filter (where content_type='music')::int as music,
           count(*) filter (where content_type='podcast')::int as podcasts
    from listening_analytics.plays where source_id=${s.sourceId}::bigint
    union all
    select 'observer', count(*) filter (where content_type='music')::int,
           count(*) filter (where content_type='podcast')::int
    from listening_analytics.plays where reconstruction_run_id=${s.runId}`;
  const archive=rows.find(row=>row.kind==='archive'), observer=rows.find(row=>row.kind==='observer');
  if (!archive || !observer) throw new Rejected(409, 'snapshot_counts_unavailable');
  return {
    archiveDigest: s.archiveDigest, runId: s.runId, identityDigest: s.identityDigest, sources: s.sources,
    archiveMusic: Number(archive.music), archivePodcasts: Number(archive.podcasts),
    observerMusic: Number(observer.music), observerPodcasts: Number(observer.podcasts),
  };
}
async function page(sql: SQL, s: Source, kind: string, cursor: string) {
  if (!/^(0|[1-9][0-9]{0,15})$/.test(cursor)) throw new Rejected(400, 'invalid_cursor');
  if (kind === 'archive') return await sql`
    select play_id::text as id, floor(extract(epoch from ended_at)*1000)::bigint::text as timestamp_ms,
      listened_ms::text, content_type, spotify_uri, item_name, creator_name, collection_name,
      reason_start, reason_end, shuffle, skipped
    from listening_analytics.plays
    where source_id=${s.sourceId}::bigint and play_id > ${cursor}::bigint and content_type in ('music','podcast')
    order by play_id limit ${pageSize}`;
  if (kind === 'observer') return await sql`
    with p as materialized (
      select * from listening_analytics.plays
      where reconstruction_run_id=${s.runId} and play_id > ${cursor}::bigint and content_type in ('music','podcast')
      order by play_id limit ${pageSize}
    ), eligible_events as materialized (
      -- Keep the snapshot-scoped event scan independent of the page's cardinality estimate.
      -- A newly reconstructed run may be estimated as one row until statistics catch up;
      -- the unfenced aggregate was then re-executed for every play by a nested loop.
      select e.spotify_uri, e.item_name, e.creator_name, e.collection_name,
        e.item_duration_ms, e.received_at, e.seq
      from listening_analytics.observer_events e
      join listening_analytics.observer_sessions os on os.session_id=e.session_id
      join listening_analytics.source_files sf on sf.source_id=os.source_id
      join listening_analytics.analysis_runs ar on ar.run_id=${s.runId} and sf.sha256=any(ar.source_hashes)
      where e.spotify_uri is not null
    ), meta as materialized (
      select e.spotify_uri,
        (array_agg(nullif(e.item_name,'') order by e.received_at desc, e.seq desc) filter(where nullif(e.item_name,'') is not null))[1] as title,
        (array_agg(nullif(e.creator_name,'') order by e.received_at desc, e.seq desc) filter(where nullif(e.creator_name,'') is not null))[1] as creator,
        (array_agg(nullif(e.collection_name,'') order by e.received_at desc, e.seq desc) filter(where nullif(e.collection_name,'') is not null))[1] as collection,
        (array_agg(e.item_duration_ms order by e.received_at desc, e.seq desc) filter(where e.item_duration_ms > 0))[1] as duration
      from eligible_events e
      join (select distinct spotify_uri from p where spotify_uri is not null) u using (spotify_uri)
      group by e.spotify_uri
    )
    select p.play_id::text as id, floor(extract(epoch from coalesce(p.ended_at,p.started_at))*1000)::bigint::text as timestamp_ms,
      p.listened_ms::text, p.content_type, p.spotify_uri,
      coalesce(nullif(p.item_name,''),m.title) as item_name,
      coalesce(nullif(p.creator_name,''),m.creator) as creator_name,
      coalesce(nullif(p.collection_name,''),m.collection) as collection_name,
      p.reason_start, p.reason_end, p.shuffle, p.skipped, p.play_outcome,
      coalesce(nullif(p.item_duration_ms,0),m.duration)::text as item_duration_ms, p.listening_session_id
    from p left join meta m using (spotify_uri) order by p.play_id`;
  throw new Rejected(400, 'invalid_kind');
}
async function bounded(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
  if (!body) throw new Rejected(400, 'missing_body');
  const reader = body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Rejected(413, 'body_too_large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset=0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset+=chunk.byteLength; }
  return bytes;
}
async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, b => b.toString(16).padStart(2,'0')).join('');
}
function storage(base: string, key: string, owner: string) {
  const prefix='/storage/v1/object/streaming-history/'+owner+'/';
  const auth={ apikey:key, Authorization:'Bearer '+key };
  const path=(name:string)=>base+prefix+name;
  const request = (name:string, init:RequestInit={})=>fetch(path(name), {
    ...init, headers:{...auth,...init.headers}, redirect:'error', signal:AbortSignal.timeout(30000),
  });
  async function get(name:string, limit:number, missing=false) {
    const r=await request(name);
    if (missing && (r.status===404 || r.status===400)) { await r.body?.cancel(); return undefined; }
    if (!r.ok) { await r.body?.cancel(); throw new Rejected(502,'storage_read_failed'); }
    return await bounded(r.body,limit);
  }
  async function put(name:string, value:Uint8Array, upsert:boolean) {
    const r=await request(name,{method:'POST',headers:{'content-type':'application/json','x-upsert':String(upsert)},body:value});
    await r.body?.cancel();
    if (!r.ok && (upsert || ![400,409].includes(r.status))) throw new Rejected(502,'storage_write_failed');
    const read=await get(name,value.byteLength);
    if (!read || await sha256(read)!==await sha256(value)) throw new Rejected(502,'storage_readback_failed');
  }
  async function removeOldAutomatic(digest:string) {
    // Only derived automatic artifacts, never the pinned release or user captures.
    if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid retired digest');
    const r=await fetch(base+'/storage/v1/object/streaming-history',{
      method:'DELETE', headers:{...auth,'content-type':'application/json'},
      body:JSON.stringify({prefixes:[owner+'/'+AUTO_PROFILE_PREFIX+digest+'.json']}),
      redirect:'error',signal:AbortSignal.timeout(30000),
    });
    await r.body?.cancel();
    if(!r.ok)throw Error('Retired profile cleanup failed');
  }
  return { get, put, removeOldAutomatic };
}
async function readManifest(st: ReturnType<typeof storage>) {
  const bytes=await st.get(PROFILE_MANIFEST_NAME,16384,true);
  return bytes ? parseProfileManifest(JSON.parse(new TextDecoder().decode(bytes))) : undefined;
}
async function handler(req: Request): Promise<Response> {
  if (!(await authorize(req))) return response({error:'unauthorized'},401);
  const db=Deno.env.get('SUPABASE_DB_URL'), base=Deno.env.get('SUPABASE_URL'), key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!db || !base || !key) return response({error:'configuration'},500);
  const sql=postgres(db,{max:1,prepare:false,onnotice:()=>{}});
  try {
    const url=new URL(req.url), action=url.searchParams.get('action');
    const src=await sources(sql);
    const st=storage(base,key,src.owner);
    if (req.method==='GET' && action==='status') {
      const current=await readManifest(st);
      if (current && snapshotKey(current.snapshot)===snapshotKey(src)) return response({status:'unchanged'});
      return response({status:'changed',snapshot:await snapshot(sql,src),current:current??null});
    }
    if (url.searchParams.get('snapshot')!==snapshotKey(src)) throw new Rejected(409,'snapshot_changed');
    if (req.method==='GET' && action==='recordings') {
      const rows=await sql`select spotify_uri, isrc, duration_ms from listening_analytics.recording_metadata
        order by spotify_uri limit 20001`;
      if (rows.length>20000) throw new Rejected(413,'recording_metadata_too_large');
      return response({rows});
    }
    if (req.method==='GET' && action==='page') {
      const rows=await page(sql,src,url.searchParams.get('kind')??'',url.searchParams.get('after')??'0');
      const body=JSON.stringify({rows});
      if (body.length>8*1024*1024) throw new Rejected(413,'page_too_large');
      // Bounded compressed pages; no raw archive or capture is downloaded into CI.
      return new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip')),{
        headers:{...headers,'content-encoding':'gzip'},
      });
    }
    if (req.method==='POST' && action==='publish') {
      const bytes=await bounded(req.body,PROFILE_MAX_BYTES);
      const raw=JSON.parse(new TextDecoder().decode(bytes));
      // The exact production decoder is exercised by the runner before publication
      // and again at consumption. Here validate the envelope, source counts and cutoff.
      const current=await readManifest(st);
      const snap=await snapshot(sql,src);
      if (current && snapshotKey(current.snapshot)===snapshotKey(snap)) return response({status:'unchanged'});
      if (current && current.snapshot.archiveDigest===snap.archiveDigest && current.snapshot.sources>snap.sources) throw new Rejected(409,'source_regression');
      if (raw.schemaVersion!==3 || raw.algorithm!=='adaptive-v3' || raw.encoding!=='compact-v3' ||
        raw.music?.recordingIdentity?.version!==1 || raw.timeZone!=='Asia/Tehran' || !Number.isSafeInteger(raw.asOfMs) || raw.asOfMs>Date.now()+60000 ||
        raw.asOfMs!==raw.stats?.latestEventMs || (current && raw.asOfMs<current.asOfMs)) throw new Rejected(400,'invalid_profile');
      validateProfileCoverage(raw.stats,snap);
      const digest=await sha256(bytes);
      const manifest:ProfileManifest={version:1,digest,asOfMs:raw.asOfMs,snapshot:snap,stats:raw.stats,
        ...(current && current.digest!==digest ? {previousDigest:current.digest} : {})};
      // Upload immutable object, verify exact bytes, THEN atomically switch the pointer.
      await st.put(AUTO_PROFILE_PREFIX+digest+'.json',bytes,false);
      // A newer sync can supersede an in-flight build; do not activate stale output.
      if (snapshotKey(await sources(sql))!==snapshotKey(src)) throw new Rejected(409,'snapshot_changed');
      await st.put(PROFILE_MANIFEST_NAME,new TextEncoder().encode(JSON.stringify(manifest)),true);
      // Retain the current/previous automatic artifact and original static pin.
      // A cleanup error must not undo the already verified publication.
      if(current?.previousDigest && current.previousDigest!==digest && current.previousDigest!==manifest.previousDigest) {
        try{await st.removeOldAutomatic(current.previousDigest);}
        catch{console.warn({event:'profile_refresh',code:'retired_profile_cleanup_failed'});}
      }
      return response({status:'published',bytes:bytes.byteLength,asOfMs:manifest.asOfMs,sources:snap.sources,
        archiveMusic:snap.archiveMusic,archivePodcasts:snap.archivePodcasts,observerMusic:raw.stats.observerMusicCount,observerPodcasts:raw.stats.observerPodcastCount});
    }
    return response({error:'invalid_action'},400);
  } catch (e) {
    // Never log SQL, JWTs, signed URLs, raw listening records, or profile content.
    const rejected=e instanceof Rejected?e:new Rejected(500,'refresh_failed');
    console.warn({event:'profile_refresh',code:rejected.code,status:rejected.status});
    return response({error:rejected.code},rejected.status);
  } finally { await sql.end().catch(()=>{}); }
}
Deno.serve(handler);
