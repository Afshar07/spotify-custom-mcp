import { z } from 'zod';
import { indexCompactProfile, type IPreferenceIndex } from '../src/recommendation/compact-profile.js';
import { parseEngineProfileV3, type IEngineProfileV3 } from '../src/recommendation/v3/index.js';
import { buildBaselineIndex, type BaselineIndex } from '../experiments/session-analytics/src/ranking.js';
import type { ScoreSet } from '../experiments/session-analytics/src/scoring.js';

import { driveProfile, type DriveProfile } from './drive-discovery.js';
import {
  AUTO_PROFILE_PREFIX, PROFILE_MANIFEST_NAME, PROFILE_REFRESH_INTERVAL_MS,
  matchesManifest, parseProfileManifest,
} from '../src/recommendation/v3/refresh-contract.js';

export interface IRecommendationEnv {
  RECOMMENDATIONS_ENABLED?: string;
  RECOMMENDATION_CANARY_CLIENT_ID?: string;
  RECOMMENDATION_V3_ENABLED?: string;
  RECOMMENDATION_V3_CANARY_CLIENT_ID?: string;
  RECOMMENDATION_V3_PROFILE_SHA256?: string;
  RECOMMENDATION_V3_AUTO_REFRESH?: string;
  RECOMMENDATION_PROJECT_REF?: string;
  RECOMMENDATION_PUBLISHABLE_KEY?: string;
  RECOMMENDATION_OWNER_ID?: string;
  RECOMMENDATION_EMAIL?: string;
  RECOMMENDATION_PASSWORD?: string;
  RECOMMENDATION_PROFILE_SHA256?: string;
  RECOMMENDATION_BASELINE_SHA256?: string;
}
const sha = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export type TRecommendationMode = 'live' | 'canary';

function validOAuthClientId(id: string | undefined): boolean {
  if (!id || id.length > 2048) return false;
  if (/^[A-Za-z0-9_-]{16}$/.test(id)) return true;
  // An existing grant can also identify its client by an HTTPS OAuth metadata document URL.
  try {
    const url = new URL(id);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export function recommendationMode(e: IRecommendationEnv): TRecommendationMode | undefined {
  const ready = /^[a-z0-9]{20}$/.test(e.RECOMMENDATION_PROJECT_REF ?? '') &&
    !!e.RECOMMENDATION_PUBLISHABLE_KEY?.startsWith('sb_publishable_') &&
    uuid.test(e.RECOMMENDATION_OWNER_ID ?? '') && !!e.RECOMMENDATION_EMAIL && !!e.RECOMMENDATION_PASSWORD &&
    sha.test(e.RECOMMENDATION_PROFILE_SHA256 ?? '') && sha.test(e.RECOMMENDATION_BASELINE_SHA256 ?? '');
  if (!ready) return;
  if (e.RECOMMENDATIONS_ENABLED === 'true') return 'live';
  if (e.RECOMMENDATIONS_ENABLED === 'canary' && validOAuthClientId(e.RECOMMENDATION_CANARY_CLIENT_ID)) {
    return 'canary';
  }
}

export function recommendationsConfigured(e: IRecommendationEnv): boolean {
  return recommendationMode(e) !== undefined;
}

export function recommendationModeForClient(e: IRecommendationEnv, clientId: string | undefined): TRecommendationMode | undefined {
  if (!clientId) return;
  const mode = recommendationMode(e);
  if (mode === 'live' || (mode === 'canary' && clientId === e.RECOMMENDATION_CANARY_CLIENT_ID)) return mode;
}

export function recommendationV3Mode(e: IRecommendationEnv): TRecommendationMode | undefined {
  const ready = /^[a-z0-9]{20}$/.test(e.RECOMMENDATION_PROJECT_REF ?? '') &&
    !!e.RECOMMENDATION_PUBLISHABLE_KEY?.startsWith('sb_publishable_') &&
    uuid.test(e.RECOMMENDATION_OWNER_ID ?? '') && !!e.RECOMMENDATION_EMAIL && !!e.RECOMMENDATION_PASSWORD &&
    sha.test(e.RECOMMENDATION_V3_PROFILE_SHA256 ?? '');
  if (!ready) return;
  if (e.RECOMMENDATION_V3_ENABLED === 'true') return 'live';
  if (e.RECOMMENDATION_V3_ENABLED === 'canary' && validOAuthClientId(e.RECOMMENDATION_V3_CANARY_CLIENT_ID)) {
    return 'canary';
  }
}

export function recommendationV3ModeForClient(e: IRecommendationEnv, clientId: string | undefined): TRecommendationMode | undefined {
  if (!clientId) return;
  const mode = recommendationV3Mode(e);
  if (mode === 'live' || (mode === 'canary' && clientId === e.RECOMMENDATION_V3_CANARY_CLIENT_ID)) return mode;
}
const evidence = z.object({ atMs:z.number().int().nonnegative(), outcome:z.enum(['completed','skipped','unknown']),
  replay:z.boolean(), signal:z.number().min(-1).max(1), weight:z.number().nonnegative(),
  decay:z.number().min(0).max(1), contribution:z.number().finite() });
const affinity = z.object({ key:z.string(), uri:z.string().optional(), name:z.string().optional(), artist:z.string().optional(),
  score:z.number().min(-1).max(1), confidence:z.number().min(0).max(1), plays:z.number().int().positive(),
  evidence:z.array(evidence).max(1) });
const baselineSchema = z.object({ schemaVersion:z.literal(1), algorithm:z.literal('observer-v1'), asOfMs:z.number().int().nonnegative(),
  sessions:z.number().int().positive(), scores:z.object({ tracks:z.array(affinity), artists:z.array(affinity) }) });
export interface IBaselineSnapshot {
  schemaVersion:1; algorithm:'observer-v1'; asOfMs:number; sessions:number; scores:ScoreSet;
}
export function parseBaseline(value:unknown,now:number):IBaselineSnapshot {
  const b=baselineSchema.parse(value);
  if(b.asOfMs>now || !b.scores.tracks.length || !b.scores.artists.length ||
    [...b.scores.tracks,...b.scores.artists].some(a=>a.evidence.some(e=>e.atMs>b.asOfMs))) throw Error('Invalid baseline cutoff or evidence');
  return b;
}
interface IAuth { token:string; expiresAt:number }
export interface IRecommendationInputs { history:IPreferenceIndex; baseline:IBaselineSnapshot; baselineIndex?:BaselineIndex }
interface ITokenResponse { access_token?:string; expires_in?:number }
interface IUserResponse { id?:string }

export class RecommendationStorage {
  private auth?:IAuth;
  private authInFlight?:Promise<string>;
  private inputs?:IRecommendationInputs;
  private inputsInFlight?:Promise<IRecommendationInputs>;
  private v3Cache?:{ digest:string; profile:IEngineProfileV3 };
  private v3InFlight=new Map<string,Promise<IEngineProfileV3>>();
  private v3RefreshInFlight?:Promise<IEngineProfileV3>;
  private v3RefreshAfter=0;
  constructor(private readonly env:IRecommendationEnv,private readonly request:typeof fetch=(input,init)=>fetch(input,init)) {}
  async verifyOwnerAuthentication(): Promise<void> { await this.token(); }
  cacheState() {
    return { inputsCached: !!this.inputs, v3Cached: !!this.v3Cache, authCached: (this.auth?.expiresAt ?? 0) > Date.now() + 60_000 };
  }
  private async send(route:string,init:RequestInit={}):Promise<Response> {
    const headers=new Headers(init.headers);
    headers.set('apikey',this.env.RECOMMENDATION_PUBLISHABLE_KEY!);
    // Workerd supports manual redirects, not redirect: 'error'. Never follow a redirect with credentials.
    const response=await this.request('https://'+this.env.RECOMMENDATION_PROJECT_REF+'.supabase.co'+route,
      {...init,redirect:'manual',signal:AbortSignal.timeout(10000),headers});
    if(response.status>=300&&response.status<400){
      await response.body?.cancel();
      throw Error('Private recommendation request was redirected');
    }
    return response;
  }
  private async token(allowDriveProfile=false,allowV3=false):Promise<string> {
    const e=this.env;
    const ownerConfigured=/^[a-z0-9]{20}$/.test(e.RECOMMENDATION_PROJECT_REF ?? '') &&
      !!e.RECOMMENDATION_PUBLISHABLE_KEY?.startsWith('sb_publishable_') &&
      uuid.test(e.RECOMMENDATION_OWNER_ID ?? '') && !!e.RECOMMENDATION_EMAIL && !!e.RECOMMENDATION_PASSWORD;
    const allowed = allowDriveProfile
      ? ownerConfigured
      : allowV3
        ? recommendationV3Mode(e) !== undefined
        : recommendationsConfigured(e);
    if(!allowed) throw Error('Private owner connection unavailable');
    if(this.auth && this.auth.expiresAt>Date.now()+60000) return this.auth.token;
    if(this.authInFlight) return this.authInFlight;
    const pending=(async()=>{
      const r=await this.send('/auth/v1/token?grant_type=password',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({email:this.env.RECOMMENDATION_EMAIL,password:this.env.RECOMMENDATION_PASSWORD})});
      if(!r.ok) throw Error('Private recommendation authentication failed');
      const data=await r.json() as ITokenResponse;
      if(!data.access_token || !Number.isFinite(data.expires_in) || data.expires_in!<=0) throw Error('Invalid authentication response');
      const u=await this.send('/auth/v1/user',{headers:{Authorization:'Bearer '+data.access_token}});
      if(!u.ok || (await u.json() as IUserResponse).id!==this.env.RECOMMENDATION_OWNER_ID) throw Error('Recommendation owner mismatch');
      this.auth={token:data.access_token,expiresAt:Date.now()+data.expires_in!*1000};
      return this.auth.token;
    })();
    this.authInFlight=pending;
    try{ return await pending; }
    finally{ if(this.authInFlight===pending) this.authInFlight=undefined; }
  }
  async driveProfile(): Promise<DriveProfile | undefined> {
    const r = await this.send('/rest/v1/rpc/observer_drive_profile', {
      method: 'POST', headers: { Authorization: 'Bearer ' + await this.token(true), 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!r.ok) {
      if (r.status === 401) this.auth = undefined;
      await r.body?.cancel();
      throw Error('Observer drive profile unavailable');
    }
    const value = await r.json();
    return value == null ? undefined : driveProfile.parse(value);
  }
  private path(name:string,read:boolean) {
    if(!/^[a-z0-9][a-z0-9.-]{0,180}$/.test(name)) throw Error('Invalid private object name');
    return '/storage/v1/object/'+(read?'authenticated/':'')+'streaming-history/'+this.env.RECOMMENDATION_OWNER_ID+'/'+name;
  }
  async download(name:string,limit=2*1024*1024,allowV3=false):Promise<ArrayBuffer> {
    const r=await this.send(this.path(name,true),{headers:{Authorization:'Bearer '+await this.token(false,allowV3)}});
    if(!r.ok) {if(r.status===401)this.auth=undefined;throw Error('Private recommendation object unavailable');}
    const reader=r.body?.getReader();
    if(!reader) throw Error('Missing private object body');
    const chunks:Uint8Array[]=[];let total=0;
    while(true){const c=await reader.read();if(c.done)break;total+=c.value.byteLength;
      if(total>limit){await reader.cancel();throw Error('Private object exceeds size limit');}chunks.push(c.value);}
    const bytes=new Uint8Array(total);let offset=0;
    for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    return bytes.buffer;
  }
  private async verified(prefix:string,digest:string,allowV3=false):Promise<unknown>{
    const bytes=await this.download(prefix+digest+'.json',2*1024*1024,allowV3);
    const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
    if(actual!==digest)throw Error('Private preference digest mismatch');
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  async loadV3Profile(now:number):Promise<IEngineProfileV3>{
    const mode=recommendationV3Mode(this.env);
    if(mode===undefined) throw Error('V3 recommendation profile unavailable');
    // Canary remains digest-pinned; automatic live loads are opt-in. The
    // expensive builder runs in CI, never in the request or a Worker cron.
    if(mode!=='live' || this.env.RECOMMENDATION_V3_AUTO_REFRESH!=='true') return this.loadPinnedV3Profile(now);
    await this.token(false,true);
    if(!this.v3Cache || now>=this.v3RefreshAfter){
      let pending=this.v3RefreshInFlight;
      if(!pending){
        pending=this.refreshV3(now);
        this.v3RefreshInFlight=pending;
      }
      try{await pending;}
      finally{if(this.v3RefreshInFlight===pending)this.v3RefreshInFlight=undefined;}
    }
    const profile=this.v3Cache?.profile;
    if(!profile || profile.asOfMs>now+60_000) throw Error('V3 profile cutoff is in the future');
    return profile;
  }
  private async refreshV3(now:number):Promise<IEngineProfileV3>{
    let previousDigest:string|undefined;
    try{
      const bytes=await this.download(PROFILE_MANIFEST_NAME,16*1024,true);
      const manifest=parseProfileManifest(JSON.parse(new TextDecoder().decode(bytes)));
      previousDigest=manifest.previousDigest;
      if(manifest.asOfMs>now+60_000)throw Error('Future automatic profile');
      // Keep a last-known-good profile on manifest regression/corruption.
      if(this.v3Cache && manifest.asOfMs<this.v3Cache.profile.asOfMs)throw Error('Automatic profile regression');
      if(this.v3Cache?.digest===manifest.digest){
        if(!matchesManifest(this.v3Cache.profile,manifest))throw Error('Automatic profile metadata mismatch');
        this.v3RefreshAfter=now+PROFILE_REFRESH_INTERVAL_MS;
        return this.v3Cache.profile;
      }
      const raw=await this.verified(AUTO_PROFILE_PREFIX,manifest.digest,true);
      const profile=parseEngineProfileV3(raw);
      if(!matchesManifest(profile,manifest))throw Error('Automatic profile metadata mismatch');
      this.v3Cache={digest:manifest.digest,profile};
      this.v3RefreshAfter=now+PROFILE_REFRESH_INTERVAL_MS;
      return profile;
    } catch {
      // Retry at most hourly per warm instance; a broken pointer must not
      // disable recommendations. The original verified digest is retained.
      this.v3RefreshAfter=now+60*60*1000;
      console.warn({event:'recommendation_v3_auto_refresh_unavailable'});
      if(this.v3Cache)return this.v3Cache.profile;
      if(previousDigest){
        try{
          const previous=parseEngineProfileV3(await this.verified(AUTO_PROFILE_PREFIX,previousDigest,true));
          if(previous.asOfMs>now+60_000 || previous.timeZone!=='Asia/Tehran')throw Error('Invalid previous profile');
          this.v3Cache={digest:previousDigest,profile:previous};
          return previous;
        }catch{/* Fall back to the original immutable production pin. */}
      }
      return this.loadPinnedV3Profile(now);
    }
  }
  private async loadPinnedV3Profile(now:number):Promise<IEngineProfileV3>{
    const digest=this.env.RECOMMENDATION_V3_PROFILE_SHA256!;
    if(this.v3Cache && this.v3Cache.digest===digest){
      await this.token(false,true);
      if(this.v3Cache.profile.asOfMs>now+60_000) throw Error('V3 profile cutoff is in the future');
      return this.v3Cache.profile;
    }
    let pending=this.v3InFlight.get(digest);
    const created=!pending;
    if(!pending){
      pending=(async()=>{
        const raw=await this.verified('engine-profile-v3-',digest,true);
        return parseEngineProfileV3(raw);
      })();
      this.v3InFlight.set(digest,pending);
    }
    let profile:IEngineProfileV3;
    try{ profile=await pending; }
    finally{ if(created && this.v3InFlight.get(digest)===pending) this.v3InFlight.delete(digest); }
    if(profile.asOfMs>now+60_000) throw Error('V3 profile cutoff is in the future');
    this.v3Cache={digest,profile};
    return profile;
  }
  async loadInputs(now:number):Promise<IRecommendationInputs>{
    if(!recommendationsConfigured(this.env)) throw Error('Private owner connection unavailable');
    let inputs=this.inputs;
    if(inputs) await this.token();
    if(!inputs){
      let pending=this.inputsInFlight;
      const created=!pending;
      if(!pending){
        pending=(async()=>{
          const [rawHistory,rawBaseline]=await Promise.all([
            this.verified('preferences-v1-',this.env.RECOMMENDATION_PROFILE_SHA256!),
            this.verified('baseline-v1-',this.env.RECOMMENDATION_BASELINE_SHA256!),
          ]);
          // Validate immutable data independently of which caller starts the
          // shared download. Each caller's cutoff is checked below.
          const history=indexCompactProfile(rawHistory,Number.MAX_SAFE_INTEGER);
          const baseline=parseBaseline(rawBaseline,Number.MAX_SAFE_INTEGER);
          const baselineIndex=buildBaselineIndex(baseline.scores);
          return {history,baseline,baselineIndex};
        })();
        this.inputsInFlight=pending;
      }
      try{ inputs=await pending; }
      finally{ if(created && this.inputsInFlight===pending) this.inputsInFlight=undefined; }
    }
    if(!Number.isFinite(now)||inputs.history.profile.asOfMs>now||inputs.baseline.asOfMs>now)throw Error('Preference cutoff is in the future');
    this.inputs=inputs;
    return inputs;
  }
  async readJson(name:string):Promise<unknown>{return JSON.parse(new TextDecoder().decode(await this.download(name,128*1024)));}
  async putImmutable(name:string,value:unknown):Promise<void>{
    const body=JSON.stringify(value);
    const r=await this.send(this.path(name,false),{method:'POST',headers:{Authorization:'Bearer '+await this.token(),
      'Content-Type':'application/json','x-upsert':'false'},body});
    await r.body?.cancel();
    if(!r.ok && r.status!==400 && r.status!==409)throw Error('Private recommendation write failed');
    const actual=new TextDecoder().decode(await this.download(name,128*1024));
    if(actual!==body)throw Error('Private record already exists with different content or failed verification');
  }
}
