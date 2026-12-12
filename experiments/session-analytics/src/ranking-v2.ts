import type { CandidatePool, CandidateTrack } from './candidates.ts';
import { artistKey, historyValue, similarity, timeBucket, type IHistoryProfile } from './history-preferences.ts';
import { detectPreferenceShift } from './preference-shift.ts';
import { score, type Affinity, type ScoreSet } from './scoring.ts';
import type { ListeningSession } from './sessionize.ts';

export interface IRankV2Options {
  nowMs: number;
  session?: ListeningSession;
  limit?: number;
  /** Opt-in until validated prospectively. */
  adaptOnShift?: boolean;
}
export interface IV2Components {
  historical: number;
  recent: number;
  session: number;
  temporal: number;
  similarity: number;
  recency: number;
}
export interface IRankedV2 extends CandidateTrack {
  rank: number;
  components: IV2Components;
}
const DAY=86_400_000;
function maps(scores: ScoreSet) {
  return {
    tracks: new Map(scores.tracks.filter(a=>a.uri).map(a=>[a.uri!,a])),
    artists: new Map(scores.artists.map(a=>[artistKey(a.artist ?? a.key),a])),
  };
}
const value = (a: Affinity | undefined) => a ? a.score*a.confidence : 0;

// Experimental weights, not tuned defaults. Evidence uncertainty shrinks each
// contribution; unknown evidence is zero, not a negative vote.
export function rankCandidatesV2(pool: CandidatePool, recent: ScoreSet, history: IHistoryProfile, options: IRankV2Options): IRankedV2[] {
  const {nowMs,session,limit=10}=options;
  if (!Number.isFinite(nowMs) || nowMs < history.asOfMs) throw new Error('Rank cutoff precedes history profile');
  const past = maps(recent);
  const prefix = (session?.segments ?? []).filter(s=>s.endMs <= nowMs);
  // The strength window counts only verdicts: completions and supported skips.
  // Unknown (sustained forward) and zero-duration segments carry no evidence
  // and must not inflate the session signal.
  const verdicts = prefix.filter(s=>s.outcome==='completed' || (s.outcome==='skipped' && s.endedBy==='next_track' && s.listenedMs>0));
  const latest = verdicts.slice(-8);
  const short = maps(score(session ? [{...session,segments:latest}] : [],{nowMs,halfLifeDays:0.02}));
  const accepted = latest.filter(s=>s.outcome==='completed').slice(-5);
  const strength = Math.min(1,latest.length/5);
  const shifted = options.adaptOnShift === true && detectPreferenceShift(prefix).detected;
  const played = new Set(prefix.map(s=>s.uri));
  const bucket = timeBucket(nowMs,history.timeZone);
  const seen = new Set<string>();
  const ranked: IRankedV2[]=[];
  for (const t of pool.tracks) {
    if (played.has(t.uri) || seen.has(t.uri)) continue;
    seen.add(t.uri);
    const artist=artistKey(t.artists[0] ?? '');
    const historical=(shifted ? 0.22 : 0.30)*(0.6*historyValue(history.artists.get(artist))+0.4*historyValue(history.tracks.get(t.uri)));
    const recentFit=(shifted ? 0.28 : 0.35)*(0.6*value(past.artists.get(artist))+0.4*value(past.tracks.get(t.uri)));
    const sessionFit=(shifted ? 0.40 : 0.25)*strength*(0.7*value(short.artists.get(artist))+0.3*value(short.tracks.get(t.uri)));
    const temporal=0.10*historyValue(history.temporal.get(bucket+'|'+artist));
    const affinity=accepted.length ? accepted.reduce((sum,s)=>sum+
      Math.max(s.uri ? similarity(history.trackGraph,s.uri,t.uri):0,
        s.artist ? similarity(history.artistGraph,artistKey(s.artist),artist):0),0)/accepted.length:0;
    const last=past.tracks.get(t.uri)?.evidence[0]?.atMs;
    const recency=last===undefined ? 0 : -0.3*Math.pow(0.5,Math.max(0,nowMs-last)/DAY/7);
    const components: IV2Components={historical,recent:recentFit,session:sessionFit,temporal,similarity:0.15*affinity,recency};
    ranked.push({...t,components,rank:Object.values(components).reduce((a,b)=>a+b,0)});
  }
  return ranked.sort((a,b)=>b.rank-a.rank || a.uri.localeCompare(b.uri)).slice(0,limit);
}
