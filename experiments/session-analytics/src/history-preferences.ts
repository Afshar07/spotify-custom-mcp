import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CandidateTrack } from './candidates.ts';

export interface IHistoryPlay {
  atMs: number;
  listenedMs: number;
  track: CandidateTrack;
  signal: number;
  weight: number;
}
export interface IHistoryEvidence { sum: number; weight: number; count: number }
export interface IHistoryGraph {
  nodes: Map<string, number>;
  edges: Map<string, Map<string, number>>;
}
export interface IHistoryProfile {
  asOfMs: number;
  timeZone: string;
  tracks: Map<string, IHistoryEvidence>;
  artists: Map<string, IHistoryEvidence>;
  temporal: Map<string, IHistoryEvidence>;
  trackGraph: IHistoryGraph;
  artistGraph: IHistoryGraph;
  catalog: CandidateTrack[];
  sessions: number;
  observations: number;
}

const DAY = 86_400_000;
const MINUTE = 60_000;
export const artistKey = (name: string) => name.trim().toLowerCase();
const validTrack = /^spotify:track:[a-zA-Z0-9]+$/;

export function parseHistoryPlay(value: unknown): IHistoryPlay | undefined {
  if (!value || typeof value !== 'object') return;
  const r = value as Record<string, unknown>;
  if (typeof r.ts !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(r.ts)) return;
  const atMs = Date.parse(r.ts);
  const uri = r.spotify_track_uri;
  const name = r.master_metadata_track_name;
  const artist = r.master_metadata_album_artist_name;
  const ms = r.ms_played;
  if (!Number.isFinite(atMs) || typeof uri !== 'string' || !validTrack.test(uri) ||
    typeof name !== 'string' || !name.trim() || typeof artist !== 'string' || !artist.trim() ||
    typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
  // Explicit end reasons outrank the historically inconsistent skipped flag.
  // No inference from network/device/account identifiers; no error or zero-play verdict.
  let signal = 0, weight = 0;
  if (ms > 0 && r.reason_start !== 'trackerror' && r.reason_end !== 'trackerror') {
    if (r.reason_end === 'trackdone') {
      // A "trackdone" shorter than 30 s is too weak to endorse a track.
      signal = ms < 30_000 ? 0 : 1;
      weight = ms < 30_000 ? 0 : r.reason_start === 'clickrow' ? 1.5 : 1;
    } else if (r.reason_end === 'fwdbtn') {
      // A sustained forward is ambiguous, not dislike; a brief forward is
      // only weakly negative.
      signal = ms < 30_000 ? -0.5 : 0;
      weight = ms < 30_000 ? 0.5 : 0;
    }
  }
  const track: CandidateTrack = { uri, name, artists: [artist] };
  if (typeof r.master_metadata_album_album_name === 'string') track.album = r.master_metadata_album_album_name;
  return { atMs, listenedMs: ms, track, signal, weight };
}

export function readPreferenceHistory(directory: string): IHistoryPlay[] {
  const files = readdirSync(directory).filter(name => /^(?:Streaming_History_Audio.*|endsong(?:_\d+)?)\.json$/i.test(name)).sort();
  if (!files.length) throw new Error('No extracted Spotify audio history files found');
  const seen = new Set<string>();
  const plays: IHistoryPlay[] = [];
  for (const file of files) {
    const rows: unknown = JSON.parse(readFileSync(join(directory, file), 'utf8'));
    if (!Array.isArray(rows)) throw new Error('Expected history array: ' + file);
    for (const row of rows) {
      const play = parseHistoryPlay(row);
      if (!play) continue;
      const key = JSON.stringify([play.atMs, play.track.uri, play.track.artists[0], play.listenedMs, play.signal, play.weight]);
      if (seen.has(key)) continue;
      seen.add(key); plays.push(play);
    }
  }
  return plays.sort((a,b) => a.atMs - b.atMs);
}

// History timestamps represent stream end. Start times are approximations;
// overlapping and zero-play rows cannot establish exact live session boundaries.
// Zero-duration rows are not listening: they neither bridge a silence gap nor
// create a session of their own.
export function historySessions(plays: IHistoryPlay[]): IHistoryPlay[][] {
  const sessions: IHistoryPlay[][] = [];
  let previousEnd = -Infinity;
  for (const play of [...plays].sort((a,b) => a.atMs - b.atMs)) {
    if (play.listenedMs === 0) continue;
    if (!sessions.length || play.atMs - play.listenedMs - previousEnd > 15 * MINUTE) sessions.push([]);
    sessions[sessions.length - 1].push(play);
    previousEnd = Math.max(previousEnd, play.atMs);
  }
  return sessions;
}
function add(map: Map<string,IHistoryEvidence>, key: string, play: IHistoryPlay, weight: number) {
  const e = map.get(key) ?? { sum: 0, weight: 0, count: 0 };
  e.sum += play.signal * weight; e.weight += weight; e.count++;
  map.set(key,e);
}
export function historyValue(e: IHistoryEvidence | undefined): number {
  return e ? e.sum / (e.weight + 3) : 0;
}
function graph(): IHistoryGraph { return { nodes: new Map(), edges: new Map() }; }
function connect(g: IHistoryGraph, keys: string[]) {
  // At most one node/pair contribution per session; only nearby accepted plays.
  const nodes = new Set(keys);
  for (const k of nodes) g.nodes.set(k,(g.nodes.get(k) ?? 0)+1);
  const pairs = new Set<string>();
  for (let i=0;i<keys.length;i++) for (let j=Math.max(0,i-5);j<i;j++) {
    if (keys[i] === keys[j]) continue;
    const pair = JSON.stringify([keys[i],keys[j]].sort());
    if (pairs.has(pair)) continue;
    pairs.add(pair);
    for (const [a,b] of [[keys[i],keys[j]],[keys[j],keys[i]]]) {
      const edges = g.edges.get(a) ?? new Map<string,number>();
      edges.set(b,(edges.get(b) ?? 0)+1); g.edges.set(a,edges);
    }
  }
}
export function similarity(g: IHistoryGraph, a: string, b: string): number {
  if (a === b) return 0;
  const support = g.edges.get(a)?.get(b) ?? 0;
  const denominator = Math.sqrt((g.nodes.get(a) ?? 0) * (g.nodes.get(b) ?? 0));
  return denominator ? support / denominator * support / (support + 3) : 0;
}
export function timeBucket(atMs: number, timeZone: string): number {
  const hour = Number(new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',hourCycle:'h23'}).format(atMs));
  return Math.floor(hour / 6);
}
export function buildHistoryProfile(plays: IHistoryPlay[], asOfMs: number, timeZone: string): IHistoryProfile {
  if (!Number.isFinite(asOfMs)) throw new Error('Invalid cutoff');
  const clock = new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',hourCycle:'h23'});
  const profile: IHistoryProfile = { asOfMs,timeZone,tracks:new Map(),artists:new Map(),temporal:new Map(),
    trackGraph:graph(),artistGraph:graph(),catalog:[],sessions:0,observations:0 };
  const catalog = new Map<string,CandidateTrack>();
  for (const session of historySessions(plays.filter(p => p.atMs <= asOfMs))) {
    profile.sessions++;
    const accepted: IHistoryPlay[] = [];
    const evidenceUris = new Set<string>();
    for (const p of session) {
      catalog.set(p.track.uri,p.track);
      if (!p.weight) continue;
      const artist = artistKey(p.track.artists[0]);
      // Only the first weighted play of a track within a session contributes
      // evidence, so a looped track does not dominate the profile.
      if (!evidenceUris.has(p.track.uri)) {
        evidenceUris.add(p.track.uri);
        profile.observations++;
        const decay = Math.pow(0.5,(asOfMs-p.atMs)/DAY/365);
        const w = p.weight*decay;
        add(profile.tracks,p.track.uri,p,w);
        add(profile.artists,artist,p,w);
        const bucket = Math.floor(Number(clock.format(p.atMs))/6);
        add(profile.temporal,bucket+'|'+artist,p,w);
      }
      if (p.signal > 0) accepted.push(p);
    }
    connect(profile.trackGraph,accepted.map(p=>p.track.uri));
    connect(profile.artistGraph,accepted.map(p=>artistKey(p.track.artists[0])));
  }
  profile.catalog=[...catalog.values()];
  return profile;
}
