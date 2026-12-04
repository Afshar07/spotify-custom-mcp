import { writeFileSync } from 'node:fs';
import { buildHistoryProfile, readPreferenceHistory, type IHistoryProfile } from './history-preferences.ts';
import { parseCompactProfile, type ICompactPreferenceProfile, type TPreferenceEntry, type IPreferenceEvidence } from '../../../src/recommendation/compact-profile.ts';

export function compactProfile(profile:IHistoryProfile,archiveSha256:string):ICompactPreferenceProfile {
  const entries = (map:Map<string,IPreferenceEvidence>):TPreferenceEntry[] =>
    [...map].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,e])=>[key,e.sum,e.weight,e.count]);
  return parseCompactProfile({schemaVersion:1,algorithm:'history-only-v2',asOfMs:profile.asOfMs,
    archiveSha256,observations:profile.observations,tracks:entries(profile.tracks),artists:entries(profile.artists)});
}
export function exportCompactProfile(directory:string,cutoff:number,archiveSha256:string,output:string) {
  // Timezone is immaterial: temporal features are not included in the snapshot.
  const profile=compactProfile(buildHistoryProfile(readPreferenceHistory(directory),cutoff,'UTC'),archiveSha256);
  writeFileSync(output,JSON.stringify(profile),{flag:'wx',mode:0o600});
  return {tracks:profile.tracks.length,artists:profile.artists.length,observations:profile.observations};
}
