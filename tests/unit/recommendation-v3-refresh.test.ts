import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { permittedWorkflow, WORKFLOW } from '../../supabase/functions/recommendation-profile-refresh/github-identity.js';
import {
  AUTO_PROFILE_PREFIX, PROFILE_MANIFEST_NAME, PROFILE_REFRESH_INTERVAL_MS,
  parseProfileManifest, projectInteraction, snapshotKey, validateProfileCoverage,
  type ProfileManifest, type ProjectedPlay, type RefreshSnapshot,
} from '../../src/recommendation/v3/refresh-contract.js';
import { buildEngineProfileV3, roundTripCompactProfileV3 } from '../../src/recommendation/v3/profile-io.js';
import { RecommendationStorage, type IRecommendationEnv } from '../../worker/recommendation-storage.js';
import type { IMusicInteraction, IPodcastInteraction } from '../../src/recommendation/v3/types.js';

const now=Date.now();
const row:ProjectedPlay={
  id:'1',timestamp_ms:String(now-100000),listened_ms:'120000',content_type:'music',
  spotify_uri:'spotify:track:abc',item_name:'Track',creator_name:'Artist',collection_name:'Album',
  reason_start:'clickrow',reason_end:'trackdone',shuffle:false,skipped:false,
};
const identity={repository_id:'1390459539',repository_owner_id:'76846765',ref:'refs/heads/main',
  ref_type:'branch',workflow_ref:WORKFLOW,runner_environment:'github-hosted',event_name:'schedule'};
const snapshot:RefreshSnapshot={archiveDigest:'a'.repeat(64),runId:'b'.repeat(64),sources:1,
  archiveMusic:1,archivePodcasts:1,observerMusic:1,observerPodcasts:1};
function artifact(at:number,snap=snapshot){
  const m=projectInteraction(row,'archive') as IMusicInteraction;
  const p=projectInteraction({...row,content_type:'podcast',spotify_uri:'spotify:episode:test',collection_name:'Show'},'archive') as IPodcastInteraction;
  const built=buildEngineProfileV3([m,{...m,source:'observer',timestampMs:at}],[p,{...p,source:'observer',timestampMs:at}],{timeZone:'Asia/Tehran'});
  const wire=roundTripCompactProfileV3(built).serialized;
  const digest=createHash('sha256').update(wire).digest('hex');
  const manifest:ProfileManifest={version:1,digest,asOfMs:built.asOfMs,snapshot:snap,stats:built.stats};
  return {wire,digest,manifest};
}
describe('automatic V3 profile refresh',()=>{
  it('only authorizes the repository-owned main workflow and supported events',()=>{
    expect(permittedWorkflow(identity)).toBe(true);
    for(const patch of [
      {repository_id:'2'},{repository_owner_id:'3'},{ref:'refs/pull/1/merge'},{ref_type:'tag'},
      {workflow_ref:WORKFLOW.replace('main','dev')},{workflow_ref:WORKFLOW.replace('recommendation-profile-refresh','another')},
      {runner_environment:'self-hosted'},{event_name:'pull_request_target'},
    ])expect(permittedWorkflow({...identity,...patch})).toBe(false);
  });
  it('projects archive and observed outcomes without inventing timestamps, metadata or completion',()=>{
    const archived=projectInteraction(row,'archive') as IMusicInteraction;
    expect(archived).toMatchObject({source:'archive',msPlayed:120000,artist:'Artist'});
    const obs=projectInteraction({...row,creator_name:'',play_outcome:'quick_skip',listening_session_id:'s1',item_duration_ms:'210000'},'observer',new Map([[archived.uri,archived]]));
    expect(obs).toMatchObject({artist:'Artist',reasonEnd:'fwdbtn',skipped:true,confidence:0.9,sessionId:'s1',durationMs:210000});
    expect(projectInteraction({...row,timestamp_ms:''},'archive')).toBeUndefined();
    expect(projectInteraction({...row,creator_name:null},'observer')).toBeUndefined();
    expect(projectInteraction({...row,content_type:'podcast',spotify_uri:'spotify:episode:xyz',creator_name:null,collection_name:'Show'},'observer')).toMatchObject({showName:'Show',episodeTitle:'Track'});
  });
  it('rejects incomplete/archive-regressed coverage and malformed manifests',()=>{
    const a=artifact(now-1000);
    expect(parseProfileManifest(a.manifest)).toEqual(a.manifest);
    expect(snapshotKey(snapshot)).toBe(snapshot.archiveDigest+':'+snapshot.runId);
    expect(()=>validateProfileCoverage({...a.manifest.stats,archiveMusicCount:0},snapshot)).toThrow('coverage');
    expect(()=>parseProfileManifest({...a.manifest,digest:'wrong'})).toThrow();
    expect(()=>parseProfileManifest({...a.manifest,asOfMs:0})).toThrow();
  });
  it('checks one small pointer per TTL, loads only a changed profile, and retains verified data when the pointer or object fails',async()=>{
    const pinned=artifact(now-5000);
    const first=artifact(now-4000);
    const second=artifact(now-3000,{...snapshot,runId:'c'.repeat(64)});
    let latest=first.manifest, broken=false, missing=false, manifestReads=0, objectReads=0;
    const profiles=new Map([[first.digest,first.wire],[second.digest,second.wire]]);
    const env:IRecommendationEnv={RECOMMENDATION_PROJECT_REF:'a'.repeat(20),RECOMMENDATION_PUBLISHABLE_KEY:'sb_publishable_fake',
      RECOMMENDATION_OWNER_ID:'12345678-1234-1234-1234-123456789012',RECOMMENDATION_EMAIL:'fixture@example.test',
      RECOMMENDATION_PASSWORD:'fixture',RECOMMENDATION_V3_PROFILE_SHA256:pinned.digest,
      RECOMMENDATION_V3_ENABLED:'true',RECOMMENDATION_V3_AUTO_REFRESH:'true'};
    const fetcher:typeof fetch=async(input)=>{
      const url=new URL(String(input)), name=url.pathname.split('/').at(-1)!;
      if(url.pathname.includes('/auth/v1/token'))return Response.json({access_token:'test',expires_in:3600});
      if(url.pathname.includes('/auth/v1/user'))return Response.json({id:env.RECOMMENDATION_OWNER_ID});
      if(name===PROFILE_MANIFEST_NAME){manifestReads++;return missing?new Response(null,{status:404}):Response.json(latest);}
      objectReads++;
      if(name===`engine-profile-v3-${pinned.digest}.json`)return new Response(pinned.wire);
      const digest=name.slice(AUTO_PROFILE_PREFIX.length,-5);
      return new Response(broken?'{}':profiles.get(digest),{status:profiles.has(digest)?200:404});
    };
    const storage=new RecommendationStorage(env,fetcher);
    const both=await Promise.all([storage.loadV3Profile(now),storage.loadV3Profile(now)]);
    expect(both.map(x=>x.asOfMs)).toEqual([first.manifest.asOfMs,first.manifest.asOfMs]);
    expect([manifestReads,objectReads]).toEqual([1,1]);
    await storage.loadV3Profile(now+10000);
    expect([manifestReads,objectReads]).toEqual([1,1]);
    await storage.loadV3Profile(now+PROFILE_REFRESH_INTERVAL_MS);
    expect([manifestReads,objectReads]).toEqual([2,1]);
    latest=second.manifest;
    expect((await storage.loadV3Profile(now+2*PROFILE_REFRESH_INTERVAL_MS)).asOfMs).toBe(second.manifest.asOfMs);
    expect([manifestReads,objectReads]).toEqual([3,2]);
    latest=first.manifest;
    expect((await storage.loadV3Profile(now+3*PROFILE_REFRESH_INTERVAL_MS)).asOfMs).toBe(second.manifest.asOfMs);
    // Cold start with an unavailable or tampered automatic profile uses the static pin.
    broken=true;
    const cold=new RecommendationStorage(env,fetcher);
    expect((await cold.loadV3Profile(now)).asOfMs).toBe(pinned.manifest.asOfMs);
    missing=true;
    expect((await new RecommendationStorage(env,fetcher).loadV3Profile(now)).asOfMs).toBe(pinned.manifest.asOfMs);
  });
});
