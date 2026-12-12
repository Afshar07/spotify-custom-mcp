import { artistKey } from './history-preferences.ts';
import { baseSignal } from './scoring.ts';
import type { PlaySegment } from './sessionize.ts';

export interface IPreferenceShift {
  detected: boolean;
  earlierPositiveArtists: string[];
  emergingArtists: string[];
  rejectedEarlier: number;
  acceptedEmerging: number;
  recentVerdicts: number;
}

/** Conservative artist-level shift hypothesis, not a mood classifier.
 * Uses two disjoint windows; one skip or one new completion is insufficient.
 * No negative verdict is inferred from stopping playback, and unknown
 * (sustained-forward) or zero-duration segments never enter the windows.
 */
export function detectPreferenceShift(segments: PlaySegment[]): IPreferenceShift {
  const eligible = segments.filter(s=>s.artist && (s.outcome==='completed' || (s.outcome==='skipped' && s.endedBy==='next_track' && s.listenedMs>0)));
  const recent = eligible.slice(-5);
  const earlier = eligible.slice(-13,-5);
  const counts = new Map<string,number>();
  for (const s of earlier) if(s.outcome==='completed') {
    const k=artistKey(s.artist!); counts.set(k,(counts.get(k)??0)+1);
  }
  const earlierPositiveArtists=[...counts].filter(([,n])=>n>=2).map(([k])=>k).sort();
  const old=new Set(earlierPositiveArtists), emerging=new Set<string>();
  let rejectedEarlier=0,acceptedEmerging=0;
  for(const s of recent){
    const k=artistKey(s.artist!);
    if(old.has(k) && baseSignal(s,30_000).signal<0) rejectedEarlier++;
    if(!old.has(k) && s.outcome==='completed'){acceptedEmerging++;emerging.add(k);}
  }
  return {detected:earlier.length>=3&&recent.length>=4&&old.size>0&&rejectedEarlier>=2&&acceptedEmerging>=2,
    earlierPositiveArtists,emergingArtists:[...emerging].sort(),rejectedEarlier,acceptedEmerging,recentVerdicts:recent.length};
}
