import {describe,it,expect,vi} from 'vitest';
import {indexCompactProfile} from '../../../src/recommendation/compact-profile.ts';
import {accumulateCandidates,buildTrial,RecommendationExperiment,type IScan,type IRecommendationState,type IRecommendationStore} from '../../../worker/recommendation-experiment.ts';
import {parseBaseline,RecommendationStorage,recommendationModeForClient,type IRecommendationEnv} from '../../../worker/recommendation-storage.ts';
import type {SpotifyClient} from '../../../src/spotify.ts';
const now=1000;
const profile=indexCompactProfile({schemaVersion:1,algorithm:'history-only-v2',asOfMs:0,archiveSha256:'a'.repeat(64),
  observations:1,tracks:[['spotify:track:a',1,1,1]],artists:[['artist',1,1,1]]},now);
const baseline=parseBaseline({schemaVersion:1,algorithm:'observer-v1',asOfMs:0,sessions:1,scores:{
  tracks:[{key:'b',uri:'spotify:track:b',score:1,confidence:1,plays:1,evidence:[]}],
  artists:[{key:'other',artist:'Other',score:1,confidence:1,plays:1,evidence:[]}]
}},now);
const env:IRecommendationEnv={RECOMMENDATIONS_ENABLED:'true',RECOMMENDATION_PROJECT_REF:'a'.repeat(20),
  RECOMMENDATION_PUBLISHABLE_KEY:'sb_publishable_fixture',RECOMMENDATION_OWNER_ID:'00000000-0000-4000-8000-000000000000',
  RECOMMENDATION_EMAIL:'fixture@example.invalid',RECOMMENDATION_PASSWORD:'fixture',
  RECOMMENDATION_PROFILE_SHA256:'a'.repeat(64),RECOMMENDATION_BASELINE_SHA256:'b'.repeat(64)};
describe('hosted recommendation rollout', () => {
  const canaryClient = 'c'.repeat(16);
  const generalClient = 'g'.repeat(16);
  const canary = {...env, RECOMMENDATIONS_ENABLED:'canary', RECOMMENDATION_CANARY_CLIENT_ID:canaryClient};

  it('keeps recommendations off without complete configuration, even for the canary client', () => {
    expect(recommendationModeForClient({...canary, RECOMMENDATIONS_ENABLED:'false'}, canaryClient)).toBeUndefined();
    expect(recommendationModeForClient({...canary, RECOMMENDATION_PASSWORD:undefined}, canaryClient)).toBeUndefined();
    expect(recommendationModeForClient({...canary, RECOMMENDATION_CANARY_CLIENT_ID:'malformed'}, 'malformed')).toBeUndefined();
  });

  it('limits canary mode to the exact authenticated client ID', () => {
    expect(recommendationModeForClient(canary, canaryClient)).toBe('canary');
    expect(recommendationModeForClient(canary, generalClient)).toBeUndefined();
    expect(recommendationModeForClient(canary, undefined)).toBeUndefined();
  });

  it('also supports the exact HTTPS client metadata identifier from an existing grant', () => {
    const metadataId = 'https://example.test/clients/connector.json';
    const settings = {...canary, RECOMMENDATION_CANARY_CLIENT_ID:metadataId};
    expect(recommendationModeForClient(settings, metadataId)).toBe('canary');
    expect(recommendationModeForClient(settings, `${metadataId}?other`)).toBeUndefined();
    const insecureId = 'http://example.test/clients/connector.json';
    expect(recommendationModeForClient({...settings, RECOMMENDATION_CANARY_CLIENT_ID:insecureId}, insecureId)).toBeUndefined();
  });

  it('promotes both the original canary client and other eligible clients to live mode', () => {
    const live = {...canary, RECOMMENDATIONS_ENABLED:'true'};
    expect(recommendationModeForClient(live, generalClient)).toBe('live');
    expect(recommendationModeForClient(live, canaryClient)).toBe('live');
  });
});
describe('blinded recommendations',()=>{
  it('refuses redirects instead of forwarding Supabase credentials', async () => {
    let attempts=0;
    const storage=new RecommendationStorage(env,async(input,init)=>{
      attempts++;
      expect(String(input)).toMatch(/^https:\/\/[a-z0-9]{20}\.supabase\.co\/auth\/v1\/token\?/);
      expect(init?.redirect).toBe('manual');
      return new Response(null,{status:307,headers:{Location:'https://other.invalid/'}});
    });
    await expect(storage.loadInputs(now)).rejects.toThrow('Private recommendation request was redirected');
    expect(attempts).toBe(1);
  });
  it('ranks candidates across pages and keeps two distinct balanced arms',()=>{
    const scan:IScan={id:'00000000-0000-4000-8000-000000000000',startedAt:now,pairs:1,offset:2,total:2,eligible:0,assignmentMask:0,
      v1:[],v2:[],profileHash:'a'.repeat(64),baselineHash:'b'.repeat(64)};
    accumulateCandidates(scan,[{uri:'spotify:track:a',name:'A',artists:['Artist']}],profile,baseline);
    accumulateCandidates(scan,[{uri:'spotify:track:b',name:'B',artists:['Other']}],profile,baseline);
    const trial=buildTrial(scan);
    expect(trial.items.map(i=>[i.arm,i.track.uri])).toEqual([['v1','spotify:track:b'],['history-only-v2','spotify:track:a']]);
    expect(trial.eligibleRows).toBe(2);
  });
  it('uses private per-pair assignment independently of the public trial ID',()=>{
    const track=(id:string)=>({uri:'spotify:track:'+id,name:id,artists:['Artist'],rank:1});
    const scan:IScan={id:'00000000-0000-4000-8000-000000000000',startedAt:now,pairs:2,
      offset:4,total:4,eligible:4,v1:[track('a'),track('b')],v2:[track('c'),track('d')],
      profileHash:'a'.repeat(64),baselineHash:'b'.repeat(64),assignmentMask:0};
    const controlFirst=buildTrial(scan);
    const challengerFirst=buildTrial({...scan,assignmentMask:3});
    expect(controlFirst.id).toBe(challengerFirst.id);
    expect(controlFirst.items.map(i=>i.id)).toEqual(challengerFirst.items.map(i=>i.id));
    expect(controlFirst.items.map(i=>i.arm)).toEqual(['v1','history-only-v2','v1','history-only-v2']);
    expect(challengerFirst.items.map(i=>i.arm)).toEqual(['history-only-v2','v1','history-only-v2','v1']);
    expect(buildTrial(scan)).toEqual(controlFirst);
  });
  it('rejects future baseline snapshots',()=>expect(()=>parseBaseline({...baseline,asOfMs:now+1},now)).toThrow());
  it('scans all pages, blinds results, persists feedback and allows identical retries',async()=>{
    const stateMap=new Map<string,unknown>(),objects=new Map<string,unknown>();
    const state:IRecommendationState={
      async get<T>(key:string){return structuredClone(stateMap.get(key)) as T|undefined;},
      async put<T>(key:string,value:T){stateMap.set(key,structuredClone(value));},
      async delete(key:string){return stateMap.delete(key);}
    };
    let loseFirstTrialWriteReply=true;
    const storage:IRecommendationStore={
      async loadInputs(){return {history:profile,baseline};},
      async readJson(key){if(!objects.has(key))throw Error('missing');return objects.get(key);},
      async putImmutable(key,value){
        if(objects.has(key)&&JSON.stringify(objects.get(key))!==JSON.stringify(value))throw Error('conflict');
        objects.set(key,structuredClone(value));
        if(loseFirstTrialWriteReply&&key.startsWith('recommendation-trial-')){
          loseFirstTrialWriteReply=false;
          throw Error('write response lost');
        }
      }
    };
    const offsets:number[]=[];
    const reader={async getSavedTracks({offset=0,limit=50}={}){
      offsets.push(offset);
      const items=Array.from({length:Math.min(limit,202-offset)},(_,i)=>{
        const n=offset+i;const id=n===200?'a':n===201?'b':'x'+n;
        return {track:{uri:'spotify:track:'+id,name:id,artists:[{name:n===200?'Artist':n===201?'Other':'Unknown'}]}};
      });
      return {offset,total:202,items,next:offset+items.length<202?'next':null};
    }} as unknown as Pick<SpotifyClient,'getSavedTracks'>;
    const engine=new RecommendationExperiment(env,state,storage);
    const first=await engine.recommend(reader,1);
    expect(first.status).toBe('continue');
    if(!('continuationId' in first)||!first.continuationId)throw Error('missing continuation');
    await expect(engine.recommend(reader,1,first.continuationId)).rejects.toThrow('write response lost');
    const resumed=new RecommendationExperiment(env,state,storage);
    const final=await resumed.recommend(reader,1,first.continuationId);
    expect(offsets).toEqual([0,50,100,150,200]);
    if(!('recommendations' in final)||!final.recommendations)throw Error('missing recommendations');
    expect(final.recommendations.map(t=>t.uri).sort()).toEqual(['spotify:track:a','spotify:track:b']);
    expect(final).not.toHaveProperty('assignmentVersion');
    expect(final).not.toHaveProperty('assignmentMask');
    expect(final.recommendations.every(t=>!('arm' in t)&&!('rank' in t))).toBe(true);
    const v1=final.recommendations.find(t=>t.uri==='spotify:track:b')!.recommendationId;
    const v2=final.recommendations.find(t=>t.uri==='spotify:track:a')!.recommendationId;
    await resumed.feedback(final.trialId,v1,'yes','yes');
    await resumed.feedback(final.trialId,v1,'yes','yes');
    await resumed.feedback(final.trialId,v2,'unsure','no');
    await expect(resumed.feedback(final.trialId,v1,'no','yes')).rejects.toThrow('conflict');
    await expect(resumed.feedback(final.trialId,'invalid','yes','yes')).rejects.toThrow();
    expect(await resumed.recommend(reader,1,first.continuationId)).toEqual(final);

    const trialKey='recommendation-trial-'+final.trialId+'.json';
    const privateTrial=objects.get(trialKey) as ReturnType<typeof buildTrial>;
    expect(privateTrial).toMatchObject({
      assignmentVersion:'private-random-v1',profileHash:'a'.repeat(64),baselineHash:'b'.repeat(64),
    });
    expect(privateTrial.items).toEqual(expect.arrayContaining([
      expect.objectContaining({id:v1,arm:'v1',rank:expect.any(Number)}),
      expect.objectContaining({id:v2,arm:'history-only-v2',rank:expect.any(Number)}),
    ]));
    expect(objects.get('recommendation-feedback-'+v1+'.json')).toMatchObject({
      trialId:final.trialId,itemId:v1,fit:'yes',replay:'yes',
    });
    expect(objects.get('recommendation-feedback-'+v2+'.json')).toMatchObject({
      trialId:final.trialId,itemId:v2,fit:'unsure',replay:'no',
    });
    expect(objects.size).toBe(3);

    // Completed trials from before the rollout still reload and accept retries.
    const {assignmentVersion:_version,...legacyTrial}=privateTrial;
    objects.set(trialKey,legacyTrial);
    expect(await resumed.recommend(reader,1,first.continuationId)).toMatchObject({
      recommendations:final.recommendations,note:expect.stringContaining('Legacy trial'),
    });
    await expect(resumed.feedback(final.trialId,v1,'yes','yes')).resolves.toMatchObject({status:'recorded'});
    const manifest=stateMap.get('recommendation-library-v1') as {startedAt:number};
    const origin=manifest.startedAt;
    const clock=vi.spyOn(Date,'now');
    try{
      clock.mockReturnValue(origin+60*60*1000-1);
      expect(await resumed.recommend(reader,1)).toMatchObject({status:'ready',librarySource:'cache',libraryRows:202});
      expect(offsets).toHaveLength(5);
      clock.mockReturnValue(origin+60*60*1000);
      const expired=await resumed.recommend(reader,1);
      expect(expired).toMatchObject({status:'continue',librarySource:'spotify',scanned:200});
      expect(offsets).toEqual([0,50,100,150,200,0,50,100,150]);
      await expect(resumed.recommend(reader,1,undefined,true)).rejects.toThrow('Finish the existing trial');
      expect(stateMap.has('recommendation-library-v1')).toBe(false);
      if(!('continuationId' in expired)||!expired.continuationId)throw Error('missing continuation');
      await expect(resumed.recommend(reader,1,expired.continuationId,true)).rejects.toThrow('only available');
      expect(await resumed.recommend(reader,1,expired.continuationId)).toMatchObject({status:'ready',libraryRows:202});
      stateMap.delete('recommendation-library-v1-page-2');
      await expect(resumed.recommend(reader,1)).rejects.toThrow('Cached library was incomplete');
      expect(offsets).toHaveLength(10);
      expect(stateMap.has('recommendation-library-v1')).toBe(false);
      expect(await resumed.recommend(reader,1)).toMatchObject({status:'continue',librarySource:'spotify',scanned:200});

    }finally{clock.mockRestore();}

  });

  it('builds the baseline index once per RecommendationStorage.loadInputs cache fill across pages and continuations', async () => {
    const rawProfileJson = JSON.stringify({
      schemaVersion: 1,
      algorithm: 'history-only-v2',
      asOfMs: 0,
      archiveSha256: 'a'.repeat(64),
      observations: 1,
      tracks: [['spotify:track:a', 1, 1, 1]],
      artists: [['artist', 1, 1, 1]],
    });
    const rawBaselineJson = JSON.stringify({
      schemaVersion: 1,
      algorithm: 'observer-v1',
      asOfMs: 0,
      sessions: 1,
      scores: {
        tracks: [{ key: 'b', uri: 'spotify:track:b', score: 1, confidence: 1, plays: 1, evidence: [] }],
        artists: [{ key: 'other', artist: 'Other', score: 1, confidence: 1, plays: 1, evidence: [] }],
      },
    });
    const sha256 = async (text: string) =>
      Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
        (b) => b.toString(16).padStart(2, '0'),
      ).join('');
    const profileSha = await sha256(rawProfileJson);
    const baselineSha = await sha256(rawBaselineJson);
    const testEnv: IRecommendationEnv = {
      ...env,
      RECOMMENDATION_PROFILE_SHA256: profileSha,
      RECOMMENDATION_BASELINE_SHA256: baselineSha,
    };

    const persisted = new Map<string, string>();
    let baselineDownloads = 0;
    const storage = new RecommendationStorage(testEnv, async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v1/token')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: testEnv.RECOMMENDATION_OWNER_ID }), { status: 200 });
      }
      if (url.endsWith(`/preferences-v1-${profileSha}.json`)) {
        return new Response(rawProfileJson, { status: 200 });
      }
      if (url.endsWith(`/baseline-v1-${baselineSha}.json`)) {
        baselineDownloads++;
        return new Response(rawBaselineJson, { status: 200 });
      }
      const match = url.match(/\/([^/]+\.json)$/);
      if (match && init?.method === 'POST') {
        persisted.set(match[1], String(init.body));
        return new Response('{}', { status: 200 });
      }
      if (match && persisted.has(match[1])) {
        return new Response(persisted.get(match[1]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    // Warm the cache via loadInputs and spy on raw score array iteration so any per-page
    // rebuilding inside rankCandidates / accumulateCandidates fails immediately.
    const inputs = await storage.loadInputs(now);
    expect(inputs.baselineIndex).toBeDefined();
    expect(await storage.loadInputs(now)).toBe(inputs);
    expect(baselineDownloads).toBe(1);

    const tracksIterSpy = vi.spyOn(inputs.baseline.scores.tracks, Symbol.iterator);
    const artistsIterSpy = vi.spyOn(inputs.baseline.scores.artists, Symbol.iterator);

    const stateMap = new Map<string, unknown>();
    const state: IRecommendationState = {
      async get<T>(key: string) {
        return structuredClone(stateMap.get(key)) as T | undefined;
      },
      async put<T>(key: string, value: T) {
        stateMap.set(key, structuredClone(value));
      },
      async delete(key: string) {
        return stateMap.delete(key);
      },
    };

    const reader = {
      async getSavedTracks({ offset = 0, limit = 50 } = {}) {
        const total = 260; // 6 pages -> 2 calls (4 pages + 2 pages)
        const items = Array.from({ length: Math.min(limit, total - offset) }, (_, i) => {
          const n = offset + i;
          const id = n === 250 ? 'a' : n === 251 ? 'b' : 'x' + n;
          return {
            track: {
              uri: 'spotify:track:' + id,
              name: id,
              artists: [{ name: n === 250 ? 'Artist' : n === 251 ? 'Other' : 'Unknown' }],
            },
          };
        });
        return { offset, total, items, next: offset + items.length < total ? 'next' : null };
      },
    } as unknown as Pick<SpotifyClient, 'getSavedTracks'>;

    const engine = new RecommendationExperiment(testEnv, state, storage);
    const first = await engine.recommend(reader, 1);
    expect(first.status).toBe('continue');
    if (!('continuationId' in first) || !first.continuationId) throw Error('missing continuation');

    const second = await engine.recommend(reader, 1, first.continuationId);
    expect(second.status).toBe('ready');
    if (!('recommendations' in second) || !second.recommendations) throw Error('missing recommendations');
    expect(second.recommendations.map((t) => t.uri).sort()).toEqual(['spotify:track:a', 'spotify:track:b']);

    // Run a second trial using the cached library snapshot while the storage stays warm.
    const cachedTrial = await engine.recommend(reader, 1);
    expect(cachedTrial).toMatchObject({ status: 'ready', librarySource: 'cache', libraryRows: 260 });

    // Baseline was downloaded and indexed once during loadInputs; zero per-page rebuilds occurred
    // across all 6 live pages and all 6 cached pages.
    expect(baselineDownloads).toBe(1);
    expect(tracksIterSpy).toHaveBeenCalledTimes(0);
    expect(artistsIterSpy).toHaveBeenCalledTimes(0);
  });
});
