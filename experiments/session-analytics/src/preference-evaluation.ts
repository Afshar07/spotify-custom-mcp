import { buildHistoryProfile, historySessions, type IHistoryPlay } from './history-preferences.ts';
import { rankCandidates } from './ranking.ts';
import { rankCandidatesV2 } from './ranking-v2.ts';
import { score } from './scoring.ts';
import type { ListeningSession, PlaySegment } from './sessionize.ts';
import type { CandidatePool } from './candidates.ts';

export interface IAgreement { pairs: number; agreement: number | null }
function agreement(positive: string[],negative: string[],scores: Map<string,number>): IAgreement {
  let pairs=0, wins=0;
  for (const p of positive) for (const n of negative) {
    if(p===n || !scores.has(p) || !scores.has(n)) continue;
    pairs++;
    const d=scores.get(p)!-scores.get(n)!;
    wins+=d>0?1:d===0?0.5:0;
  }
  return {pairs,agreement:pairs?wins/pairs:null};
}

// Frozen-profile historical holdout: label only actual exposures, no inferred
// dislikes for unplayed candidates. Train/holdout split is chronological.
export function evaluateHistorical(plays:IHistoryPlay[], cutoff:number, timeZone:string) {
  const profile=buildHistoryProfile(plays,cutoff,timeZone);
  const sessions=historySessions(plays.filter(p=>p.atMs>cutoff));
  const trainingSessions: ListeningSession[]=historySessions(plays.filter(p=>p.atMs<=cutoff)).map(s=>{
    const segments: PlaySegment[]=s.filter(p=>p.weight>0).map(p=>({
      uri:p.track.uri,name:p.track.name,artist:p.track.artists[0],startMs:p.atMs-p.listenedMs,endMs:p.atMs,
      listenedMs:p.listenedMs,outcome:p.signal>0?'completed':p.listenedMs<30_000?'skipped':'unknown',endedBy:'next_track'
    }));
    return {startMs:s[0].atMs-s[0].listenedMs,endMs:s[s.length-1].atMs,segments,sourceFiles:[]};
  });
  const baseline=score(trainingSessions,{nowMs:cutoff});
  // No future metadata from the archive catalog; observed exposure metadata is
  // used only to score the actual held-out exposures, not generate a pool.
  const rows=sessions.map(s=>{
    const nowMs=Math.max(cutoff,s[0].atMs-s[0].listenedMs);
    const tracks=[...new Map(s.filter(p=>p.weight>0).map(p=>[p.track.uri,p.track])).values()];
    const pool:CandidatePool={tracks,problems:[]};
    const positive=s.filter(p=>p.signal>0).map(p=>p.track.uri);
    const negative=s.filter(p=>p.signal<0).map(p=>p.track.uri);
    const v1=rankCandidates(pool,baseline,{nowMs,limit:tracks.length});
    const v2=rankCandidatesV2(pool,{tracks:[],artists:[]},profile,{nowMs,limit:tracks.length});
    return {v1:agreement(positive,negative,new Map(v1.map(t=>[t.uri,t.rank]))),
      v2:agreement(positive,negative,new Map(v2.map(t=>[t.uri,t.rank])))};
  });
  return {cutoff,trainingObservations:profile.observations,heldOutSessions:sessions.length,
    v1:aggregate(rows.map(r=>r.v1)),v2:aggregate(rows.map(r=>r.v2)),
    note:'Historical exposure separation; baseline uses reconstructed archive segments, not live observer data. No causal acceptance claim.'};
}
function aggregate(rows:IAgreement[]) {
  const valid=rows.filter(r=>r.agreement!==null);
  const pairs=valid.reduce((sum,r)=>sum+r.pairs,0);
  return {sessions:valid.length,pairs,pairWeighted:pairs?valid.reduce((sum,r)=>sum+r.agreement!*r.pairs,0)/pairs:null,
    sessionMean:valid.length?valid.reduce((sum,r)=>sum+r.agreement!,0)/valid.length:null};
}

// Walk forward by whole observer session; never learn from held-out outcomes.
// This evaluates frozen preference separation, not live shift detection.
export function evaluateObserver(sessions:ListeningSession[], history:IHistoryPlay[], timeZone:string) {
  const ordered=[...sessions].sort((a,b)=>a.startMs-b.startMs);
  const rows=ordered.map((s,i)=>{
    const prior=ordered.slice(0,i).filter(p=>p.endMs<=s.startMs);
    const scores=score(prior,{nowMs:s.startMs});
    const profile=buildHistoryProfile(history,s.startMs,timeZone);
    const tracks=[...new Map(s.segments.filter(p=>p.uri&&p.name&&p.artist).map(p=>[p.uri!,{uri:p.uri!,name:p.name!,artists:[p.artist!]}])).values()];
    const pool:CandidatePool={tracks,problems:[]};
    const positive=s.segments.filter(p=>p.outcome==='completed'&&p.uri).map(p=>p.uri!);
    const negative=s.segments.filter(p=>p.outcome==='skipped'&&p.endedBy==='next_track'&&p.uri).map(p=>p.uri!);
    const a=rankCandidates(pool,scores,{nowMs:s.startMs,limit:tracks.length});
    const b=rankCandidatesV2(pool,scores,profile,{nowMs:s.startMs,limit:tracks.length});
    return {v1:agreement(positive,negative,new Map(a.map(t=>[t.uri,t.rank]))),
      v2:agreement(positive,negative,new Map(b.map(t=>[t.uri,t.rank])))};
  });
  return {sessions:ordered.length,v1:aggregate(rows.map(r=>r.v1)),v2:aggregate(rows.map(r=>r.v2)),
    note:'Frozen within each observed session. Does not measure recommendations actually surfaced or accepted.'};
}
