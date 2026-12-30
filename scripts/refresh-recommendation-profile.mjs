// Runs on a trusted GitHub-hosted runner. No output artifacts or private logs.
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';

const audience='spotify-observer-profile-refresh';
const pageSize=10000;
const maxRows=2_000_000;
const maxBytes=2*1024*1024;
const statePath=join(process.env.RUNNER_TEMP || '/tmp','observer-profile-refresh-state.json');
const project=process.env.OBSERVER_PROJECT_REF;
const mode=process.argv[2];
let stage='configuration';
if (!/^[a-z0-9]{20}$/.test(project || '') || !['probe','build'].includes(mode)) {
  console.error('Profile refresh configuration invalid'); process.exit(1);
}
const base='https://'+project+'.supabase.co/functions/v1/recommendation-profile-refresh';
let cachedToken, tokenExpires=0;
async function token() {
  if(cachedToken && Date.now()<tokenExpires)return cachedToken;
  const requestUrl=process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken=process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) throw Error('OIDC unavailable');
  const url=new URL(requestUrl);
  url.searchParams.set('audience',audience);
  const r=await fetch(url,{headers:{Authorization:'Bearer '+requestToken},redirect:'error',signal:AbortSignal.timeout(20000)});
  if (!r.ok) throw Error('OIDC request failed');
  const data=await r.json();
  if (typeof data.value!=='string') throw Error('OIDC response invalid');
  cachedToken=data.value; tokenExpires=Date.now()+3*60_000;
  return cachedToken;
}
async function request(action, query={}, body) {
  const url=new URL(base);
  url.searchParams.set('action',action);
  for(const [k,v] of Object.entries(query)) url.searchParams.set(k,String(v));
  const r=await fetch(url,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+await token(),...(body===undefined?{}:{'content-type':'application/json'})},body,redirect:'error',signal:AbortSignal.timeout(90000)});
  if(!r.ok) {
    // Sanitized server error codes only. No raw response/body, URL or bearer.
    let code='request_failed';
    try {const value=await r.json(); if(typeof value.error==='string' && /^[a-z_]{1,60}$/.test(value.error)) code=value.error;}catch{}
    throw Error(`HTTP ${r.status} ${code}`);
  }
  return r;
}
async function readJson(r, limit=8*1024*1024) {
  const chunks=[]; let size=0;
  for await (const chunk of r.body) {
    size+=chunk.byteLength;
    if(size>limit) throw Error('Response exceeds limit');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function status() {return readJson(await request('status'),64*1024);}
async function run(){
  stage='probe';
  if(mode==='probe'){
    const value=await status();
    if(value.status!=='changed' && value.status!=='unchanged') throw Error('Unexpected refresh status');
    await writeFile(statePath,JSON.stringify(value),{mode:0o600});
    if(process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,'changed='+(value.status==='changed')+'\n');
    console.log(JSON.stringify({status:value.status}));
    return;
  }
  const {parseRefreshSnapshot,snapshotKey,projectInteraction,validateProfileCoverage,parseProfileManifest}=await import('../src/recommendation/v3/refresh-contract.ts');
  const {buildEngineProfileV3,roundTripCompactProfileV3}=await import('../src/recommendation/v3/profile-io.ts');
  const {rankMusicCandidates}=await import('../src/recommendation/v3/music-ranker.ts');
  const {rankPodcastCandidates}=await import('../src/recommendation/v3/podcast-ranker.ts');
  const state=JSON.parse(await readFile(statePath,'utf8'));
  if(state.status!=='changed') return;
  const snap=parseRefreshSnapshot(state.snapshot);
  const current=state.current?parseProfileManifest(state.current):undefined;
  const fingerprint=snapshotKey(snap);
  const music=[],podcast=[],catalog=new Map();
  stage='recording_metadata';
  const verified=await readJson(await request('recordings',{snapshot:fingerprint}),4*1024*1024);
  if(!Array.isArray(verified.rows)||verified.rows.length>20000)throw Error('Invalid recording metadata');
  const recordingEvidence=new Map();
  for(const row of verified.rows){
    if(!/^spotify:track:[A-Za-z0-9]{22}$/.test(row.spotify_uri)||
       !/^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(row.isrc)||
       !Number.isSafeInteger(row.duration_ms)||row.duration_ms<=0||recordingEvidence.has(row.spotify_uri))throw Error('Invalid recording metadata');
    recordingEvidence.set(row.spotify_uri,{isrc:row.isrc,recordingDurationMs:row.duration_ms});
  }

  async function collect(kind, expected) {
    if(!Number.isSafeInteger(expected)||expected<0||expected>maxRows)throw Error('Source volume exceeds bound');
    let after=0,seen=0;
    while(true){
      const value=await readJson(await request('page',{snapshot:fingerprint,kind,after}));
      if(!Array.isArray(value.rows)||value.rows.length>pageSize)throw Error('Invalid source page');
      if(!value.rows.length)break;
      for(const row of value.rows){
        const id=Number(row.id);
        if(!Number.isSafeInteger(id)||id<=after)throw Error('Nonmonotonic source page');
        after=id; seen++;
        if(seen>expected)throw Error('Unexpected extra source rows');
        const p=projectInteraction(row,kind,catalog);
        if(!p)continue;
        if('artist' in p)music.push({...p,...recordingEvidence.get(p.uri)});else podcast.push(p);
        if(kind==='archive')catalog.set(p.uri,p);
      }
      if(value.rows.length<pageSize)break;
    }
    if(seen!==expected)throw Error('Incomplete source page coverage');
  }
  stage='archive_projection'; await collect('archive',snap.archiveMusic+snap.archivePodcasts);
  stage='observer_projection'; await collect('observer',snap.observerMusic+snap.observerPodcasts);
  stage='build'; const profile=buildEngineProfileV3(music,podcast,{timeZone:'Asia/Tehran'});
  validateProfileCoverage(profile.stats,snap);
  if(current && profile.asOfMs<current.asOfMs)throw Error('Profile cutoff regression');
  if(profile.asOfMs>Date.now()+60000)throw Error('Future profile cutoff');
  stage='compact_validation';
  const compact=roundTripCompactProfileV3(profile);
  if(!compact.size.withinWorkerLimit || Buffer.byteLength(compact.serialized)>maxBytes)throw Error('Profile exceeds 2 MiB limit');
  validateProfileCoverage(compact.profile.stats,snap);
  if(compact.profile.music.recordingIdentity?.version!==1)throw Error('Missing recording identity index');
  if(compact.profile.asOfMs!==profile.asOfMs || compact.profile.stats.latestEventMs!==profile.stats.latestEventMs)throw Error('Compact cutoff mismatch');
  // Smoke both rankers with private candidates; only counts leave the process.
  const tracks=Object.values(compact.profile.music.tracks).slice(0,20).map(t=>({uri:t.uri,title:t.title,artist:t.artist,source:'history'}));
  const episodes=Object.values(compact.profile.podcast.episodes).slice(0,20).map(e=>({uri:e.uri,title:e.title,showName:compact.profile.podcast.shows[e.showKey]?.name||e.showKey,source:'history'}));
  const nowMs=profile.asOfMs+60_000;
  const mr=rankMusicCandidates(compact.profile,{candidates:tracks,nowMs,limit:5,mode:'adaptive'});
  const pr=rankPodcastCandidates(compact.profile,{candidates:episodes,nowMs,limit:5,mode:'auto',excludeCompleted:false,excludeLikelyCompleted:false});
  if(!mr.recommendations.length || !pr.recommendations.length)throw Error('Ranking smoke failed');
  stage='publication';
  const result=await readJson(await request('publish',{snapshot:fingerprint},compact.serialized),64*1024);
  if(!['published','unchanged'].includes(result.status))throw Error('Publication not confirmed');
  console.log(JSON.stringify({status:result.status,bytes:Buffer.byteLength(compact.serialized),
    asOf:new Date(profile.asOfMs).toISOString(),sources:snap.sources,
    archiveMusic:profile.stats.archiveMusicCount,archivePodcasts:profile.stats.archivePodcastCount,
    observerMusic:profile.stats.observerMusicCount,observerPodcasts:profile.stats.observerPodcastCount,recordingAliases:Object.keys(compact.profile.music.recordingIdentity.aliasToUri).length,verifiedIsrcs:Object.keys(compact.profile.music.recordingIdentity.isrcToUri).length}));
}
try{await run();}
catch(e){
  // Never emit dependency stack traces or private input values in public CI.
  const msg=e instanceof Error?e.message:'';
  const safe=/^HTTP [0-9]{3} [a-z_]{1,60}$/.test(msg) || ['Profile exceeds 2 MiB limit','Profile source coverage regression','Incomplete source page coverage','Ranking smoke failed','Profile cutoff regression'].includes(msg);
  console.error(`Profile refresh failed at ${stage}${safe?': '+msg:''}`); process.exitCode=1;
}
