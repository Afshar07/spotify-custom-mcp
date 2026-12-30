// Recording identity is separate from playlist/song diversity keys. Preserve
// version qualifiers; a live, remix or re-recording is not the studio track.
import { normalizeText } from './normalize.js';
import type { IMusicInteraction, IMusicProfile, IMusicTrackProfile, IRecordingIdentityIndex } from './types.js';

export const RECORDING_IDENTITY_VERSION = 1;
export const validIsrc = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(value);
export const recordingMetadataKey = (title: string, artist: string): string =>
  JSON.stringify([normalizeText(artist), normalizeText(title)]);
const compatibleDuration = (a?: number, b?: number): boolean =>
  !a || !b || Math.abs(a - b) <= 2000;

interface Evidence {
  uri: string; key: string; timestamp: number; codes: Set<string>;
  minDuration?: number; maxDuration?: number; completions: number[];
}

/** Exact ISRC is authoritative. Metadata-only matches are inferred, never
 * persisted as verified ISRCs, and refused for conflicting codes/durations. */
export function aggregateRecordingIdentities(events: readonly IMusicInteraction[], asOfMs: number) {
  const entries = new Map<string, Evidence>();
  for (const e of events) {
    if (!e.uri || !e.artist || !e.title || e.timestampMs > asOfMs + 60_000) continue;
    let item = entries.get(e.uri);
    const key = recordingMetadataKey(e.title, e.artist);
    if (!item) {
      item = { uri: e.uri, key, timestamp: e.timestampMs, codes: new Set(), completions: [] };
      entries.set(e.uri, item);
    }
    if (e.timestampMs >= item.timestamp) { item.timestamp = e.timestampMs; item.key = key; }
    if (validIsrc(e.isrc)) item.codes.add(e.isrc);
    const duration = e.recordingDurationMs ?? e.durationMs;
    if (duration && duration > 0) {
      item.minDuration = Math.min(item.minDuration ?? Infinity, duration);
      item.maxDuration = Math.max(item.maxDuration ?? 0, duration);
    } else if (e.reasonEnd === 'trackdone' && e.msPlayed >= 30000 && e.msPlayed <= 1800000) {
      // Archive rows lack catalog durations. Two consistent longest completed
      // plays give a cautious estimate; a single or conflicting event is insufficient.
      item.completions.push(e.msPlayed);
      item.completions.sort((a,b)=>b-a);
      item.completions.length = Math.min(item.completions.length, 2);
    }
  }
  const parent = new Map<string, string>();
  function root(uri: string): string {
    const p = parent.get(uri);
    if (!p || p === uri) return uri;
    const r = root(p); parent.set(uri, r); return r;
  }
  function union(a: string, b: string) {
    const ra = root(a), rb = root(b);
    if (ra !== rb) { const [first, second] = [ra, rb].sort(); parent.set(second!, first!); }
  }
  const byCode = new Map<string, string>(), byKey = new Map<string, Evidence[]>();
  for (const item of entries.values()) {
    if (!item.maxDuration && item.completions.length === 2 &&
        compatibleDuration(item.completions[0], item.completions[1])) {
      item.minDuration = item.maxDuration = item.completions[0];
    }
    if (item.codes.size === 1) {
      const code = [...item.codes][0]!;
      const old = byCode.get(code);
      if (old) union(old, item.uri); else byCode.set(code, item.uri);
    }
    const group = byKey.get(item.key) ?? [];
    group.push(item); byKey.set(item.key, group);
  }
  const blocked = new Set<string>();
  for (const [key, items] of byKey) {
    const codes = new Set(items.flatMap(item => [...item.codes]));
    const mins = items.flatMap(item => item.minDuration ? [item.minDuration] : []);
    const maxs = items.flatMap(item => item.maxDuration ? [item.maxDuration] : []);
    if (codes.size > 1 || (mins.length && maxs.length && !compatibleDuration(Math.min(...mins), Math.max(...maxs)))) {
      blocked.add(key); continue;
    }
    // No guessed equality for metadata-only items without credible duration.
    const eligible = items.filter(item=>item.minDuration && item.maxDuration);
    for (const item of eligible.slice(1)) union(eligible[0]!.uri, item.uri);
    if (new Set(items.map(item=>root(item.uri))).size > 1) blocked.add(key);
  }
  const reps = new Map<string, Evidence>();
  for (const item of entries.values()) {
    const group = root(item.uri), prev = reps.get(group);
    if (!prev || item.timestamp > prev.timestamp || (item.timestamp === prev.timestamp && item.uri < prev.uri)) reps.set(group, item);
  }
  const aliasToUri: Record<string, string> = Object.create(null);
  const isrcToUri: Record<string, string> = Object.create(null);
  const representative = new Map<string, string>(), durations = new Map<string, number>();
  for (const item of entries.values()) {
    const rep = reps.get(root(item.uri))!.uri;
    representative.set(item.uri, rep);
    if (item.uri !== rep) aliasToUri[item.uri] = rep;
    if (item.codes.size === 1) isrcToUri[[...item.codes][0]!] = rep;
    if (item.maxDuration) durations.set(rep, Math.max(durations.get(rep) ?? 0, item.maxDuration));
  }
  return { representative, aliasToUri, isrcToUri, blocked: [...blocked].sort(), durations };
}

export function makeRecordingIndex(
  tracks: Record<string, IMusicTrackProfile>,
  aliasToUri: Record<string, string>, isrcToUri: Record<string, string>, blocked: readonly string[],
): IRecordingIdentityIndex {
  const blockedSet = new Set(blocked);
  const byMetadata: Record<string, string> = Object.create(null);
  for (const t of Object.values(tracks)) {
    const key = recordingMetadataKey(t.title, t.artist);
    if (blockedSet.has(key)) continue;
    if (byMetadata[key] && byMetadata[key] !== t.uri) {
      blockedSet.add(key); delete byMetadata[key];
    } else byMetadata[key] = t.uri;
  }
  const keptCodes = Object.fromEntries(Object.entries(isrcToUri).filter(([, uri]) => Object.hasOwn(tracks, uri)));
  return {
    version: RECORDING_IDENTITY_VERSION,
    aliasToUri: Object.fromEntries(Object.entries(aliasToUri).filter(([, uri]) => Object.hasOwn(tracks, uri))),
    isrcToUri: keptCodes,
    isrcByUri: Object.fromEntries(Object.entries(keptCodes).map(([code, uri]) => [uri, code])),
    byMetadata, blocked: [...blockedSet].sort(),
  };
}

export function recordingUri(music: IMusicProfile, candidate: {
  uri?: string; title?: string; artist?: string; isrc?: string; durationMs?: number;
}): string | undefined {
  const i = music.recordingIdentity;
  if (!i) return (candidate.uri && Object.hasOwn(music.tracks, candidate.uri)) ? candidate.uri : undefined;
  const actual = candidate.uri ? i.aliasToUri[candidate.uri] ?? candidate.uri : undefined;
  const byCode = validIsrc(candidate.isrc) ? i.isrcToUri[candidate.isrc] : undefined;
  if (byCode) return byCode;
  if (actual && Object.hasOwn(music.tracks, actual)) {
    if (validIsrc(candidate.isrc) && i.isrcByUri[actual] && i.isrcByUri[actual] !== candidate.isrc) return undefined;
    return actual;
  }
  if (!candidate.title || !candidate.artist) return undefined;
  const uri = i.byMetadata[recordingMetadataKey(candidate.title, candidate.artist)];
  if (!uri) return undefined;
  // If the candidate has a different verified recording code, don't conflate it.
  if (validIsrc(candidate.isrc) && i.isrcByUri[uri] && i.isrcByUri[uri] !== candidate.isrc) return undefined;
  const duration = music.tracks[uri]?.durationMs;
  if (!duration || !candidate.durationMs || !compatibleDuration(duration, candidate.durationMs)) return undefined;
  return uri;
}
