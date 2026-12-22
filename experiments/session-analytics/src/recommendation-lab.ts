import { randomInt, randomUUID } from 'node:crypto';
import { historyOnlyScore, normalizeArtist, type IPreferenceIndex } from '../../../src/recommendation/compact-profile.ts';
import type { CandidateTrack } from './candidates.ts';
import { score } from './scoring.ts';
import type { ListeningSession } from './sessionize.ts';

export type Arm = 'history' | 'observer';
export type Verdict = 'A' | 'B' | 'tie' | 'neither';
const isTrack = (uri?: string): uri is string => /^spotify:track:[A-Za-z0-9]+$/.test(uri ?? '');
const keyOrder = (a: string,b: string) => a < b ? -1 : a > b ? 1 : 0;
export interface RankedLabTrack {track: CandidateTrack; history: number; observer: number}

/** History-only control; add just confidence-shrunk recent evidence in B. */
export function rankLab(pool: readonly CandidateTrack[], history: IPreferenceIndex,
    sessions: readonly ListeningSession[], cutoff: number): RankedLabTrack[] {
  if(!Number.isFinite(cutoff) || history.profile.asOfMs>cutoff) throw Error('Invalid ranking cutoff');
  // Drop entire sessions crossing the cutoff, not just future segments.
  const closed = sessions.filter(s=>s.endMs<cutoff);
  // One stable URI/normalized artist identity per play; reject conflicting
  // artist metadata rather than let a last-write-wins map override evidence.
  const identities=new Map<string,Set<string>>();
  for(const s of closed) for(const p of s.segments){
    if(!isTrack(p.uri)||p.endMs>=cutoff||!p.artist?.trim())continue;
    const artists=identities.get(p.uri)??new Set<string>();
    artists.add(normalizeArtist(p.artist)); identities.set(p.uri,artists);
  }
  const prior = closed.map(s=>({...s,segments:s.segments.flatMap(p=>{
    if(!isTrack(p.uri)||p.endMs>=cutoff||!p.artist?.trim()||identities.get(p.uri)?.size!==1)return [];
    return [{...p,name:p.uri,artist:normalizeArtist(p.artist)}];
  })}));
  // Do not mix podcasts, missing track IDs, or future observations into affinities.
  const scores = score(prior,{nowMs:cutoff});
  const track = new Map(scores.tracks.filter(t=>t.uri).map(t=>[t.uri!,t]));
  const artist = new Map(scores.artists.map(a=>[normalizeArtist(a.artist ?? a.key),a]));
  // Affinities use score * evidence weight/(evidence weight+1).
  const value = (a: {score:number;confidence:number}|undefined)=>a ? a.score*a.confidence : 0;
  const seen=new Set<string>();
  const result:RankedLabTrack[]=[];
  for(const candidate of pool) {
    if(!isTrack(candidate.uri)||!candidate.name.trim()||!candidate.artists[0]?.trim()||seen.has(candidate.uri)) continue;
    seen.add(candidate.uri);
    const base=historyOnlyScore(candidate,history).total;
    const recent=0.35*(0.6*value(artist.get(normalizeArtist(candidate.artists[0])))+0.4*value(track.get(candidate.uri)));
    result.push({track:candidate,history:base,observer:base+recent});
  }
  return result;
}

export interface PrivatePair {id:string; a:CandidateTrack; b:CandidateTrack; aArm:Arm}
export interface LabTrial {version:1; id:string; cutoff:number; poolSize:number; pairs:PrivatePair[]}
export interface LabVote {pairId:string; verdict:Verdict}

/**
 * Present equally sized arms from the same pool. Identical top choices are
 * agreement, not a useful blind comparison. Skip them rather than force an
 * artificial contrast. Independent random orientation; no repeated songs.
 */
export function createLabTrial(ranked: readonly RankedLabTrack[], cutoff: number,
    requestedPairs=3, flip:()=>boolean=()=>randomInt(2)===1):LabTrial {
  if(!Number.isSafeInteger(requestedPairs)||requestedPairs<1||requestedPairs>10) throw Error('Expected 1–10 pairs');
  const order=(arm:Arm)=>[...ranked].sort((a,b)=>b[arm]-a[arm]||keyOrder(a.track.uri,b.track.uri));
  const history=order('history'), observer=order('observer');
  const used=new Set<string>(),pairs:PrivatePair[]=[];
  const id=randomUUID();
  while(pairs.length<requestedPairs){
    const a=history.find(x=>!used.has(x.track.uri)),b=observer.find(x=>!used.has(x.track.uri));
    if(!a||!b)break;
    used.add(a.track.uri);used.add(b.track.uri);
    if(a.track.uri===b.track.uri)continue;
    const swapped=flip();
    pairs.push({id:id+'-'+(pairs.length+1),a:swapped?b.track:a.track,b:swapped?a.track:b.track,
      aArm:swapped?'observer':'history'});
  }
  return {version:1,id,cutoff,poolSize:ranked.length,pairs};
}

/** The public artifact has no scores, profiles, or assignment. */
export function publicLabTrial(trial:LabTrial) {
  return {id:trial.id,cutoff:trial.cutoff,poolSize:trial.poolSize,
    pairs:trial.pairs.map(({id,a,b})=>({id,A:a,B:b}))};
}

export function recordLabVote(trial:LabTrial,votes:readonly LabVote[],pairId:string,verdict:Verdict): LabVote[] {
  if(!trial.pairs.some(p=>p.id===pairId))throw Error('Unknown pair');
  if(!['A','B','tie','neither'].includes(verdict))throw Error('Invalid verdict');
  const prior=votes.find(v=>v.pairId===pairId);
  if(prior&&prior.verdict!==verdict)throw Error('Pair already judged; previous verdict preserved');
  return prior?[...votes]:[...votes,{pairId,verdict}];
}

export function summarizeLab(trial:LabTrial,votes:readonly LabVote[]) {
  // Do not expose per-pair assignment, even after the trial.
  const result={pairs:trial.pairs.length,judged:0,history:0,observer:0,tie:0,neither:0};
  let checked:LabVote[]=[];
  for(const vote of votes)checked=recordLabVote(trial,checked,vote.pairId,vote.verdict);
  for(const vote of checked){
    const pair=trial.pairs.find(p=>p.id===vote.pairId)!;
    result.judged++;
    if(vote.verdict==='tie'||vote.verdict==='neither')result[vote.verdict]++;
    else result[vote.verdict==='A'?pair.aArm:pair.aArm==='history'?'observer':'history']++;
  }
  return result;
}
