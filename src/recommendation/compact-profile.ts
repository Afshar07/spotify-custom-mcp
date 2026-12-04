// Portable, dependency-free representation for the history-only challenger.
// No raw events, titles, album names, graphs, or account/device identifiers.
export type TPreferenceEntry = [key: string, sum: number, weight: number, count: number];
export interface ICompactPreferenceProfile {
  schemaVersion: 1;
  algorithm: 'history-only-v2';
  asOfMs: number;
  archiveSha256: string;
  observations: number;
  tracks: TPreferenceEntry[];
  artists: TPreferenceEntry[];
}
export interface IPreferenceEvidence {
  sum: number;
  weight: number;
  count: number;
}
export interface IPreferenceIndex {
  profile: ICompactPreferenceProfile;
  tracks: Map<string, IPreferenceEvidence>;
  artists: Map<string, IPreferenceEvidence>;
}
export interface IHistoryCandidate {
  uri: string;
  artists: string[];
}
export interface IHistoryRankScore {
  track: number;
  artist: number;
  total: number;
}
const TRACK = /^spotify:track:[a-zA-Z0-9]+$/;
const SHA = /^[a-f0-9]{64}$/;
export function normalizeArtist(name: string): string {
  return name.trim().toLowerCase();
}
function entries(value: unknown, tracks: boolean): TPreferenceEntry[] {
  if (!Array.isArray(value) || value.length > 200_000) throw new Error('Invalid profile entries');
  const seen = new Set<string>();
  return value.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== 4) throw new Error('Invalid evidence entry');
    const [key,sum,weight,count] = row;
    if (typeof key !== 'string' || !key || (tracks ? !TRACK.test(key) : key !== normalizeArtist(key)) ||
      seen.has(key) || typeof sum !== 'number' || !Number.isFinite(sum) ||
      typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 ||
      Math.abs(sum) > weight + 1e-8 || !Number.isSafeInteger(count) || count < 1 ||
      weight > count * 1.5 + 1e-8) throw new Error('Invalid preference evidence');
    seen.add(key);
    return [key,sum,weight,count];
  });
}
export function parseCompactProfile(value: unknown): ICompactPreferenceProfile {
  if (!value || typeof value !== 'object') throw new Error('Invalid profile');
  const p = value as Record<string, unknown>;
  if (p.schemaVersion !== 1 || p.algorithm !== 'history-only-v2' ||
    typeof p.asOfMs !== 'number' || !Number.isSafeInteger(p.asOfMs) || p.asOfMs < 0 ||
    typeof p.archiveSha256 !== 'string' || !SHA.test(p.archiveSha256) ||
    typeof p.observations !== 'number' || !Number.isSafeInteger(p.observations) || p.observations < 1)
    throw new Error('Unsupported or invalid profile');
  const tracks = entries(p.tracks, true), artists = entries(p.artists, false);
  if (tracks.reduce((n,r)=>n+r[3],0) !== p.observations ||
      artists.reduce((n,r)=>n+r[3],0) !== p.observations) throw new Error('Profile observation count mismatch');
  return {schemaVersion:1,algorithm:'history-only-v2',asOfMs:p.asOfMs,archiveSha256:p.archiveSha256,
    observations:p.observations,tracks,artists};
}
export function indexCompactProfile(value: unknown, nowMs: number): IPreferenceIndex {
  const profile = parseCompactProfile(value);
  if (!Number.isFinite(nowMs) || nowMs < profile.asOfMs) throw new Error('Profile cutoff is in the future');
  const map = (rows:TPreferenceEntry[]) => new Map(rows.map(([key,sum,weight,count])=>[key,{sum,weight,count}]));
  return {profile,tracks:map(profile.tracks),artists:map(profile.artists)};
}
function affinity(e: IPreferenceEvidence | undefined): number {
  return e ? e.sum / (e.weight + 3) : 0;
}
/** Identical historical component to the unshifted V2; no other features.
 * Frozen at the profile cutoff, matching the held-out experiment. Rebuild to refresh.
 */
export function historyOnlyScore(candidate:IHistoryCandidate,index:IPreferenceIndex):IHistoryRankScore {
  const artist = affinity(index.artists.get(normalizeArtist(candidate.artists[0] ?? '')));
  const track = affinity(index.tracks.get(candidate.uri));
  return {artist,track,total:0.30*(0.6*artist+0.4*track)};
}
