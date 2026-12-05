import { z } from 'zod';
import { rankCandidates } from '../experiments/session-analytics/src/ranking.js';
import type { CandidateTrack } from '../experiments/session-analytics/src/candidates.js';
import type { SpotifyClient } from '../src/spotify.js';
import { historyOnlyScore, type IPreferenceIndex } from '../src/recommendation/compact-profile.js';
import { errorResult,jsonResult,type IToolContext } from '../src/tools/shared.js';
import { RecommendationStorage, recommendationsConfigured, type IRecommendationEnv, type IBaselineSnapshot, type IRecommendationInputs, type TRecommendationMode } from './recommendation-storage.js';

export const RECOMMENDATION_TOOLS=['get_personal_recommendations','submit_recommendation_feedback'] as const;
const idSchema=z.string().uuid();
const verdictSchema=z.enum(['yes','somewhat','no','unsure']);
type TVerdict=z.infer<typeof verdictSchema>;
type TArm='v1'|'history-only-v2';
const ASSIGNMENT_VERSION='private-random-v1';
interface IRanked extends CandidateTrack {rank:number}
export interface IScan {
  id:string;startedAt:number;pairs:number;offset:number;total?:number;eligible:number;
  v1:IRanked[];v2:IRanked[];profileHash:string;baselineHash:string;assignmentMask?:number;
}
interface ITrialItem {id:string;arm:TArm;track:CandidateTrack;rank:number}
interface ITrial {schemaVersion:1;id:string;createdAt:number;profileHash:string;baselineHash:string;
  libraryRows:number;eligibleRows:number;items:ITrialItem[];assignmentVersion?:typeof ASSIGNMENT_VERSION}
interface IFeedback {schemaVersion:1;trialId:string;itemId:string;fit:TVerdict;replay:TVerdict}
export interface IRecommendationState {
  get<T>(key:string):Promise<T|undefined>;
  put<T>(key:string,value:T):Promise<void>;
  delete(key:string):Promise<boolean>;
}
export interface IRecommendationStore {
  loadInputs(now:number):Promise<IRecommendationInputs>;
  readJson(name:string):Promise<unknown>;
  putImmutable(name:string,value:unknown):Promise<void>;
}
type TLibraryReader=Pick<SpotifyClient,'getSavedTracks'>;
const SCAN='recommendation-active-scan';
const SCAN_TTL=30*60*1000;
const PAGE_SIZE=50;
const PAGES_PER_CALL=4;
const trackUri=/^spotify:track:[A-Za-z0-9]+$/;
const byV1=(a:IRanked,b:IRanked)=>b.rank-a.rank||a.name.localeCompare(b.name);
const byV2=(a:IRanked,b:IRanked)=>b.rank-a.rank||a.uri.localeCompare(b.uri);
function top(rows:IRanked[],limit:number,compare:(a:IRanked,b:IRanked)=>number):IRanked[]{
  const seen=new Set<string>();
  return rows.sort(compare).filter(t=>{if(seen.has(t.uri))return false;seen.add(t.uri);return true;}).slice(0,limit);
}
export function accumulateCandidates(scan:IScan,tracks:CandidateTrack[],history:IPreferenceIndex,baseline:IBaselineSnapshot):void{
  const limit=scan.pairs*2;
  const v1=rankCandidates({tracks,problems:[]},baseline.scores,{nowMs:scan.startedAt,limit:tracks.length});
  scan.v1=top([...scan.v1,...v1.map(({uri,name,artists,album,durationMs,rank})=>({uri,name,artists,album,durationMs,rank}))],limit,byV1);
  scan.v2=top([...scan.v2,...tracks.map(t=>({...t,rank:historyOnlyScore(t,history).total}))],limit,byV2);
  scan.eligible+=tracks.length;
}
export function buildTrial(scan:IScan):ITrial{
  const {assignmentMask}=scan;
  if(assignmentMask===undefined)throw Error('Missing private trial assignment');
  // One independent random bit per pair, unrelated to the public trial ID.
  // Persisted before scanning so rebuilding an interrupted write is deterministic.
  const used=new Set<string>(),items:ITrialItem[]=[];
  for(let i=0;i<scan.pairs;i++){
    const order:TArm[]=(assignmentMask & (1<<i))?['history-only-v2','v1']:['v1','history-only-v2'];
    const pair:ITrialItem[]=[];
    const tentative=new Set(used);
    for(const arm of order){
      const t=(arm==='v1'?scan.v1:scan.v2).find(x=>!tentative.has(x.uri));
      if(!t)break;
      tentative.add(t.uri);
      const {rank,...track}=t;
      pair.push({id:scan.id+'-'+(items.length+pair.length+1),arm,track,rank});
    }
    if(pair.length!==2)break;
    for(const item of pair){used.add(item.track.uri);items.push(item);}
  }
  if(!items.length)throw Error('Not enough distinct eligible tracks for a balanced experiment');
  return {schemaVersion:1,id:scan.id,createdAt:scan.startedAt,profileHash:scan.profileHash,baselineHash:scan.baselineHash,
    libraryRows:scan.offset,eligibleRows:scan.eligible,items,assignmentVersion:ASSIGNMENT_VERSION};
}
function publicTrial(t:ITrial){
  return {status:'ready',trialId:t.id,libraryRows:t.libraryRows,eligibleRows:t.eligibleRows,
    recommendations:t.items.map(({id,track})=>({recommendationId:id,...track})),
    note:t.assignmentVersion
      ? 'Blinded balanced recommendations. Present in this order; do not infer arms. Ask fit now and would replay. No playback changed.'
      : 'Legacy trial. Start a new trial for blinded evaluation. No playback changed.'};
}
const trialSchema=z.object({schemaVersion:z.literal(1),id:idSchema,createdAt:z.number().int().nonnegative(),
  assignmentVersion:z.literal(ASSIGNMENT_VERSION).optional(),
  profileHash:z.string().regex(/^[a-f0-9]{64}$/),baselineHash:z.string().regex(/^[a-f0-9]{64}$/),
  libraryRows:z.number().int().nonnegative(),eligibleRows:z.number().int().nonnegative(),
  items:z.array(z.object({id:z.string(),arm:z.enum(['v1','history-only-v2']),rank:z.number().finite(),
    track:z.object({uri:z.string().regex(trackUri),name:z.string(),artists:z.array(z.string()),album:z.string().optional(),durationMs:z.number().optional()})})).min(2).max(10)});
export class RecommendationExperiment {
  private busy=false;
  private readonly recordPrefix: 'recommendation' | 'recommendation-canary';
  constructor(private readonly env:IRecommendationEnv,private readonly state:IRecommendationState,
    private readonly storage:IRecommendationStore=new RecommendationStorage(env), mode:TRecommendationMode='live') {
    this.recordPrefix = mode === 'canary' ? 'recommendation-canary' : 'recommendation';
  }
  async recommend(spotify:TLibraryReader,pairs:number,continuationId?:string){
    if(this.busy)throw Error('Recommendation experiment busy; retry the same continuation');
    this.busy=true;
    try{
      if(!recommendationsConfigured(this.env))throw Error('Recommendation experiment not configured');
      let scan=await this.state.get<IScan>(SCAN);
      const now=Date.now();
      if(scan&&scan.assignmentMask===undefined){
        // Retire unfinished legacy scans. Already-published trials remain readable.
        await this.state.delete(SCAN);
        scan=undefined;
      }
      if(continuationId){
        if(!scan||scan.id!==continuationId)return publicTrial(await this.readTrial(continuationId));
        if(now-scan.startedAt>SCAN_TTL){await this.state.delete(SCAN);throw Error('Scan expired; start a new experiment');}
      }else{
        if(scan&&now-scan.startedAt<=SCAN_TTL)return {status:'continue',continuationId:scan.id,
          scanned:scan.offset,total:scan.total,note:'Continue the existing scan using continuationId.'};
        scan={id:crypto.randomUUID(),startedAt:now,pairs,offset:0,eligible:0,v1:[],v2:[],
          assignmentMask:crypto.getRandomValues(new Uint8Array(1))[0],
          profileHash:this.env.RECOMMENDATION_PROFILE_SHA256!,baselineHash:this.env.RECOMMENDATION_BASELINE_SHA256!};
        await this.state.put(SCAN,scan);
      }
      if(scan.profileHash!==this.env.RECOMMENDATION_PROFILE_SHA256||scan.baselineHash!==this.env.RECOMMENDATION_BASELINE_SHA256){
        await this.state.delete(SCAN);throw Error('Preference inputs changed; start a new scan');
      }
      const inputs=await this.storage.loadInputs(scan.startedAt);
      for(let pageNo=0;pageNo<PAGES_PER_CALL&&(scan.total===undefined||scan.offset<scan.total);pageNo++){
        const page=await spotify.getSavedTracks({offset:scan.offset,limit:PAGE_SIZE});
        if(page.offset!==scan.offset||!Number.isSafeInteger(page.total)||page.total<0||
          (scan.total!==undefined&&scan.total!==page.total)||(!page.items.length&&scan.offset<page.total)){
          await this.state.delete(SCAN);throw Error('Liked Songs changed or pagination was inconsistent; restart experiment');
        }
        scan.total=page.total;
        const tracks:CandidateTrack[]=[];
        for(const row of page.items){
          const t=row.track;
          if(!t||t.is_local||!trackUri.test(t.uri)||!t.name||!t.artists?.length)continue;
          tracks.push({uri:t.uri,name:t.name,artists:t.artists.map(a=>a.name),album:t.album?.name,durationMs:t.duration_ms});
        }
        accumulateCandidates(scan,tracks,inputs.history,inputs.baseline);
        scan.offset+=page.items.length;
        if(scan.offset>page.total||(!page.next&&scan.offset<page.total)){await this.state.delete(SCAN);throw Error('Incomplete library scan');}
        await this.state.put(SCAN,scan);
      }
      if(scan.offset<scan.total!)return {status:'continue',continuationId:scan.id,scanned:scan.offset,total:scan.total,
        note:'Call get_personal_recommendations again with continuationId until ready. No partial recommendations.'};
      const trial=buildTrial(scan);
      await this.storage.putImmutable(this.recordPrefix+'-trial-'+trial.id+'.json',trial);
      await this.state.delete(SCAN);
      return publicTrial(trial);
    }finally{this.busy=false;}
  }
  private async readTrial(id:string):Promise<ITrial>{
    const trial=trialSchema.parse(await this.storage.readJson(this.recordPrefix+'-trial-'+id+'.json'));
    if(trial.id!==id||trial.items.some((i,index)=>i.id!==id+'-'+(index+1)))throw Error('Invalid experiment record');
    return trial;
  }
  async feedback(trialId:string,itemId:string,fit:TVerdict,replay:TVerdict){
    const trial=await this.readTrial(trialId);
    if(!trial.items.some(i=>i.id===itemId))throw Error('Recommendation does not belong to this trial');
    const value:IFeedback={schemaVersion:1,trialId,itemId,fit,replay};
    await this.storage.putImmutable(this.recordPrefix+'-feedback-'+itemId+'.json',value);
    return {status:'recorded',trialId,recommendationId:itemId,fit,replay};
  }
}
export function registerRecommendationTools(ctx:IToolContext,mode:TRecommendationMode,experiment?:RecommendationExperiment){
  const canaryInput:Record<string,z.ZodLiteral<true>>={};
  if(mode==='canary')canaryInput.canary=z.literal(true).describe('Required for this verification-only call. Records are separate from live preference data.');
  ctx.registerTool('get_personal_recommendations',{
    description:(mode === 'canary' ? 'Verification only. Pass canary=true on every call. ' : '')+
      'Start or resume a blinded balanced V1/history-only V2 trial across all Liked Songs. Continue until status ready. Persists private trial assignment; never changes Spotify playback.',
    inputSchema:{...canaryInput,pairs:z.number().int().min(1).max(5).default(3),continuationId:idSchema.optional()},
    annotations:{readOnlyHint:false,destructiveHint:false}
  },async({pairs,continuationId})=>{
    if(!experiment)return errorResult('Recommendation experiment unavailable');
    try{return jsonResult(await experiment.recommend(ctx.spotify,pairs,continuationId));}catch(e){return errorResult(e);}
  });
  ctx.registerTool('submit_recommendation_feedback',{
    description:(mode === 'canary'
      ? 'Verification only. Pass canary=true and use only operator-specified test verdicts for a canary trial. '
      : 'Record only the listener’s explicitly stated fit-now and would-replay verdicts for an actual trial recommendation. ')+
      'Never guess or reveal the ranker. Identical retries are safe; corrections are not supported.',
    inputSchema:{...canaryInput,trialId:idSchema,recommendationId:z.string().regex(/^[a-f0-9-]{36}-[1-9][0-9]?$/i),fit:verdictSchema,replay:verdictSchema},
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}
  },async({trialId,recommendationId,fit,replay})=>{
    if(!experiment)return errorResult('Recommendation experiment unavailable');
    try{return jsonResult(await experiment.feedback(trialId,recommendationId,fit,replay));}catch(e){return errorResult(e);}
  });
}
