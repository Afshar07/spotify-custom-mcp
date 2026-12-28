import {createHash} from 'node:crypto';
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

describe('RecommendationStorage caching and single-flight coalescing', () => {
  const ownerId = '00000000-0000-4000-8000-000000000000';
  const asOfMs = 1_700_000_000_000;
  const validNow = asOfMs + 10_000;
  const rawHistoryJson = JSON.stringify({
    schemaVersion: 1, algorithm: 'history-only-v2', asOfMs,
    archiveSha256: 'a'.repeat(64), observations: 1,
    tracks: [['spotify:track:a', 1, 1, 1]], artists: [['artist', 1, 1, 1]],
  });
  const rawBaselineJson = JSON.stringify({
    schemaVersion: 1, algorithm: 'observer-v1', asOfMs, sessions: 1,
    scores: {
      tracks: [{ key: 'b', uri: 'spotify:track:b', score: 1, confidence: 1, plays: 1, evidence: [] }],
      artists: [{ key: 'other', artist: 'Other', score: 1, confidence: 1, plays: 1, evidence: [] }],
    },
  });
  const uniformHourlyInt = Array.from({ length: 24 }, () => 42);
  const rawV3Json = JSON.stringify({
    schemaVersion: 3,
    algorithm: 'adaptive-v3',
    encoding: 'compact-v3',
    builtAtMs: asOfMs,
    asOfMs,
    timeZone: 'UTC',
    stats: {
      archiveMusicPlays: 10, observerMusicPlays: 2,
      archivePodcastPlays: 2, observerPodcastPlays: 1,
      firstEventMs: asOfMs - 86_400_000, lastEventMs: asOfMs,
    },
    music: {
      totals: [12, 2, 1, 1],
      globalHourly: uniformHourlyInt,
      globalWeekendShare: 350,
      clusters: [['c0', 'Artist', ['Artist'], 1, 12, 1.0, uniformHourlyInt, 350]],
      artists: [['artist', 'Artist', 4, 4, 8, 8, 12, 12, 11, 1, 12, 11, 1, 2, 10, 1, 0, [0, 100], 350, 1.0]],
      tracks: [['track0', 'Track 0', 0, 4, 4, 8, 8, 12, 12, 11, 1, 12, 11, 1, 2, 0]],
      trackGraph: [], artistGraph: [], artistTransitions: [], clusterTransitions: [], forgottenFavoriteIdxs: [],
    },
    podcast: {
      totals: [3, 2, 1, 1, 1],
      globalHourly: uniformHourlyInt,
      globalWeekendShare: 300,
      shows: [], episodes: [], showGraph: [], topics: [],
    },
  });
  const historySha = createHash('sha256').update(rawHistoryJson).digest('hex');
  const baselineSha = createHash('sha256').update(rawBaselineJson).digest('hex');
  const v3Sha = createHash('sha256').update(rawV3Json).digest('hex');
  const fullEnv: IRecommendationEnv = {
    RECOMMENDATIONS_ENABLED: 'true',
    RECOMMENDATION_V3_ENABLED: 'true',
    RECOMMENDATION_PROJECT_REF: 'a'.repeat(20),
    RECOMMENDATION_PUBLISHABLE_KEY: 'sb_publishable_fixture',
    RECOMMENDATION_OWNER_ID: ownerId,
    RECOMMENDATION_EMAIL: 'fixture@example.invalid',
    RECOMMENDATION_PASSWORD: 'fixture',
    RECOMMENDATION_PROFILE_SHA256: historySha,
    RECOMMENDATION_BASELINE_SHA256: baselineSha,
    RECOMMENDATION_V3_PROFILE_SHA256: v3Sha,
  };
  const objects = new Map<string, string>([
    [`preferences-v1-${historySha}.json`, rawHistoryJson],
    [`baseline-v1-${baselineSha}.json`, rawBaselineJson],
    [`engine-profile-v3-${v3Sha}.json`, rawV3Json],
  ]);

  function makeSupabaseFetch(opts: {
    delayMs?: number;
    expiresIn?: number;
    onRequest?: (method: string, pathname: string) => Response | undefined | Promise<Response | undefined>;
  } = {}) {
    const calls: string[] = [];
    const fn: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.pathname}`);
      if (opts.onRequest) {
        const override = await opts.onRequest(method, url.pathname);
        if (override) return override;
      }
      if (opts.delayMs) await new Promise(resolve => setTimeout(resolve, opts.delayMs));
      if (url.pathname === '/auth/v1/token') {
        return Response.json({ access_token: 'tok-1', expires_in: opts.expiresIn ?? 3600 });
      }
      if (url.pathname === '/auth/v1/user') {
        return Response.json({ id: ownerId });
      }
      const prefix = `/storage/v1/object/authenticated/streaming-history/${ownerId}/`;
      if (url.pathname.startsWith(prefix)) {
        const key = url.pathname.slice(prefix.length);
        const body = objects.get(key);
        if (body !== undefined) return new Response(body, { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(null, { status: 404 });
    };
    return { fetch: fn, calls };
  }

  it('rejects loadInputs synchronously when configuration is incomplete without calling fetch', async () => {
    const { fetch: mockFetch, calls } = makeSupabaseFetch();
    const storage = new RecommendationStorage({ ...fullEnv, RECOMMENDATIONS_ENABLED: 'false' }, mockFetch);
    await expect(storage.loadInputs(validNow)).rejects.toThrow('Private owner connection unavailable');
    expect(calls).toEqual([]);
  });

  it('serves warm cache hits with a valid token, coalesces expired auth refresh, and denies revoked auth', async () => {
    let clockNow = validNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clockNow);
    try {
      let revoked = false;
      const { fetch: mockFetch, calls } = makeSupabaseFetch({
        expiresIn: 120,
        onRequest: (_method, pathname) => revoked && pathname === '/auth/v1/token'
          ? new Response(null, { status: 401 }) : undefined,
      });
      const storage = new RecommendationStorage(fullEnv, mockFetch);

      const firstV3 = await storage.loadV3Profile(clockNow);
      const firstInputs = await storage.loadInputs(clockNow);
      expect(storage.cacheState()).toEqual({ inputsCached: true, v3Cached: true, authCached: true });

      const callsBeforeWarm = calls.length;
      expect(await storage.loadV3Profile(clockNow)).toBe(firstV3);
      expect(await storage.loadInputs(clockNow)).toBe(firstInputs);
      expect(calls.slice(callsBeforeWarm)).toEqual([]);

      // Previously authenticated profile data can only be served after renewing
      // the expired owner token. Concurrent cache hits share one exchange.
      clockNow += 5 * 60_000;
      expect(storage.cacheState()).toEqual({ inputsCached: true, v3Cached: true, authCached: false });
      const [warmV3, warmInputs] = await Promise.all([
        storage.loadV3Profile(clockNow), storage.loadInputs(clockNow),
      ]);
      expect(warmV3).toBe(firstV3);
      expect(warmInputs).toBe(firstInputs);
      expect(calls.slice(callsBeforeWarm)).toEqual(['POST /auth/v1/token', 'GET /auth/v1/user']);

      await expect(storage.loadV3Profile(asOfMs - 60_001)).rejects.toThrow('V3 profile cutoff is in the future');
      await expect(storage.loadInputs(asOfMs - 1)).rejects.toThrow('Preference cutoff is in the future');

      revoked = true;
      clockNow += 5 * 60_000;
      const beforeRevocation = calls.length;
      const denied = await Promise.allSettled([storage.loadV3Profile(clockNow), storage.loadInputs(clockNow)]);
      expect(denied.every(result => result.status === 'rejected' && result.reason.message === 'Private recommendation authentication failed')).toBe(true);
      expect(calls.slice(beforeRevocation)).toEqual(['POST /auth/v1/token']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('checks each coalesced input caller cutoff independently even when the first caller is too early', async () => {
    const { fetch: mockFetch, calls } = makeSupabaseFetch({ delayMs: 10 });
    const storage = new RecommendationStorage(fullEnv, mockFetch);
    const [tooEarly, valid] = await Promise.allSettled([
      storage.loadInputs(asOfMs - 1), storage.loadInputs(validNow),
    ]);
    expect(tooEarly).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'Preference cutoff is in the future' }) });
    expect(valid).toMatchObject({ status: 'fulfilled', value: { baseline: { asOfMs } } });
    expect(calls.filter(c => c.endsWith(`preferences-v1-${historySha}.json`))).toHaveLength(1);
    expect(calls.filter(c => c.endsWith(`baseline-v1-${baselineSha}.json`))).toHaveLength(1);
  });

  it('coalesces 5 concurrent cold-start loadV3Profile calls into 1 token, 1 user, and 1 object download', async () => {
    const { fetch: mockFetch, calls } = makeSupabaseFetch({ delayMs: 15 });
    const storage = new RecommendationStorage(fullEnv, mockFetch);

    const results = await Promise.all(Array.from({ length: 5 }, () => storage.loadV3Profile(validNow)));
    expect(results).toHaveLength(5);
    for (const p of results) expect(p).toBe(results[0]);

    expect(calls.filter(c => c === 'POST /auth/v1/token')).toHaveLength(1);
    expect(calls.filter(c => c === 'GET /auth/v1/user')).toHaveLength(1);
    expect(calls.filter(c => c.endsWith(`engine-profile-v3-${v3Sha}.json`))).toHaveLength(1);
  });

  it('coalesces 5 concurrent cold-start loadInputs calls and fetches preferences and baseline in parallel', async () => {
    let storageInFlight = 0;
    let maxStorageInFlight = 0;
    const { fetch: mockFetch, calls } = makeSupabaseFetch({
      delayMs: 15,
      onRequest: async (_method, pathname) => {
        if (!pathname.startsWith('/storage/v1/object/')) return undefined;
        storageInFlight++;
        maxStorageInFlight = Math.max(maxStorageInFlight, storageInFlight);
        await new Promise(resolve => setTimeout(resolve, 20));
        storageInFlight--;
        const prefix = `/storage/v1/object/authenticated/streaming-history/${ownerId}/`;
        const body = objects.get(pathname.slice(prefix.length));
        return new Response(body, { headers: { 'Content-Type': 'application/json' } });
      },
    });
    const storage = new RecommendationStorage(fullEnv, mockFetch);

    const results = await Promise.all(Array.from({ length: 5 }, () => storage.loadInputs(validNow)));
    expect(results).toHaveLength(5);
    for (const r of results) expect(r).toBe(results[0]);

    expect(calls.filter(c => c === 'POST /auth/v1/token')).toHaveLength(1);
    expect(calls.filter(c => c === 'GET /auth/v1/user')).toHaveLength(1);
    expect(calls.filter(c => c.endsWith(`preferences-v1-${historySha}.json`))).toHaveLength(1);
    expect(calls.filter(c => c.endsWith(`baseline-v1-${baselineSha}.json`))).toHaveLength(1);
    expect(maxStorageInFlight).toBe(2);
  });

  it('recovers cleanly after concurrent auth, loadV3Profile, and loadInputs failures without caching errors', async () => {
    // 1. Concurrent token() failure (HTTP 500) via verifyOwnerAuthentication()
    let failAuth = true;
    const authMock = makeSupabaseFetch({
      delayMs: 10,
      onRequest: (_method, pathname) => {
        if (failAuth && pathname === '/auth/v1/token') return new Response(null, { status: 500 });
        return undefined;
      },
    });
    const authStorage = new RecommendationStorage(fullEnv, authMock.fetch);
    const authBatch = await Promise.allSettled(Array.from({ length: 3 }, () => authStorage.verifyOwnerAuthentication()));
    for (const res of authBatch) {
      expect(res.status).toBe('rejected');
      if (res.status === 'rejected') expect(res.reason.message).toBe('Private recommendation authentication failed');
    }
    expect(authMock.calls.filter(c => c === 'POST /auth/v1/token')).toHaveLength(1);
    failAuth = false;
    await expect(authStorage.verifyOwnerAuthentication()).resolves.toBeUndefined();

    // 2. Concurrent loadV3Profile() failure (HTTP 500 on object GET)
    let failV3 = true;
    const v3Mock = makeSupabaseFetch({
      delayMs: 10,
      onRequest: (_method, pathname) => {
        if (failV3 && pathname.includes('engine-profile-v3-')) return new Response(null, { status: 500 });
        return undefined;
      },
    });
    const v3Storage = new RecommendationStorage(fullEnv, v3Mock.fetch);
    const v3Batch = await Promise.allSettled(Array.from({ length: 3 }, () => v3Storage.loadV3Profile(validNow)));
    for (const res of v3Batch) {
      expect(res.status).toBe('rejected');
      if (res.status === 'rejected') expect(res.reason.message).toBe('Private recommendation object unavailable');
    }
    expect(v3Storage.cacheState().v3Cached).toBe(false);
    failV3 = false;
    await expect(v3Storage.loadV3Profile(validNow)).resolves.toMatchObject({ asOfMs });
    expect(v3Storage.cacheState().v3Cached).toBe(true);

    // 3. Concurrent loadInputs() failure (307 redirect on auth)
    let failInputs = true;
    const inputsMock = makeSupabaseFetch({
      delayMs: 10,
      onRequest: (_method, pathname) => {
        if (failInputs && pathname === '/auth/v1/token') {
          return new Response(null, { status: 307, headers: { Location: 'https://other.invalid/' } });
        }
        return undefined;
      },
    });
    const inputsStorage = new RecommendationStorage(fullEnv, inputsMock.fetch);
    const inputsBatch = await Promise.allSettled(Array.from({ length: 3 }, () => inputsStorage.loadInputs(validNow)));
    for (const res of inputsBatch) {
      expect(res.status).toBe('rejected');
      if (res.status === 'rejected') expect(res.reason.message).toBe('Private recommendation request was redirected');
    }
    expect(inputsMock.calls.filter(c => c === 'POST /auth/v1/token')).toHaveLength(1);
    expect(inputsStorage.cacheState().inputsCached).toBe(false);
    failInputs = false;
    await expect(inputsStorage.loadInputs(validNow)).resolves.toMatchObject({ baseline: { asOfMs } });
    expect(inputsStorage.cacheState().inputsCached).toBe(true);
  });
});
