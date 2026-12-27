// Portable Multi-Channel Independent Candidate Retrieval & Audit Engine.
// Retrieves candidates strictly from an as-of-time catalog WITHOUT target injection,
// enabling true Recall@K and End-to-End Retrieve -> Rank evaluation.

import {
  buildCanonicalTrackKey,
  computeCircadianLift,
  getLocalTimeParts,
  splitArtistCredits,
} from '../../../../src/recommendation/v3/normalize.js';
import type {
  IEngineProfileV3,
  IMusicCandidate,
  IMusicSessionEvent,
} from '../../../../src/recommendation/v3/types.js';
import { SessionSequenceIndex } from './sequence-model.js';

export type TRetrievalStrategyName =
  | 'baseline_popularity'
  | 'baseline_recency_21d'
  | 'v3_static_pool'
  | 'v4_multichannel';

export interface IRetrievedCandidate {
  candidate: IMusicCandidate;
  canonicalKey: string;
  channels: string[];
  retrievalScore: number;
}

export interface IAsOfCatalogIndex {
  byCanonical: Map<string, IMusicCandidate>;
  byUri: Map<string, IMusicCandidate>;
  byArtistKey: Map<string, IMusicCandidate[]>;
  popularityOrder: IMusicCandidate[];
  recencyOrder: IMusicCandidate[];
  v3StaticOrder: IMusicCandidate[];
  forgottenOrder: IMusicCandidate[];
}

/**
 * Builds an immutable as-of-time catalog index strictly from a training profile (ZERO future items).
 */
export function buildAsOfCatalogIndex(profile: IEngineProfileV3): IAsOfCatalogIndex {
  const byCanonical = new Map<string, IMusicCandidate>();
  const byUri = new Map<string, IMusicCandidate>();
  const byArtistKey = new Map<string, IMusicCandidate[]>();

  const tracks = Object.values(profile.music.tracks);
  for (const t of tracks) {
    const cand: IMusicCandidate = {
      uri: t.uri,
      title: t.title,
      artist: t.artist,
      ...(t.album ? { album: t.album } : {}),
      ...(t.durationMs ? { durationMs: t.durationMs } : {}),
      source: 'asof_catalog',
    };
    byUri.set(t.uri, cand);
    if (!byCanonical.has(t.canonicalKey)) {
      byCanonical.set(t.canonicalKey, cand);
    }
    const primaryArtist = t.artistKeys[0] ?? splitArtistCredits(t.artist)[0] ?? '';
    if (primaryArtist) {
      let arr = byArtistKey.get(primaryArtist);
      if (!arr) {
        arr = [];
        byArtistKey.set(primaryArtist, arr);
      }
      arr.push(cand);
    }
  }

  // Sort each artist's tracks by combined short+long affinity so per-artist lookup is fast & deterministic
  for (const [, arr] of byArtistKey) {
    arr.sort((a, b) => {
      const ta = profile.music.tracks[a.uri];
      const tb = profile.music.tracks[b.uri];
      const sa = ta ? ta.horizons.shortWeight * 2.5 + ta.horizons.mediumWeight + ta.acceptedCount * 0.15 : 0;
      const sb = tb ? tb.horizons.shortWeight * 2.5 + tb.horizons.mediumWeight + tb.acceptedCount * 0.15 : 0;
      return sb - sa || a.uri.localeCompare(b.uri);
    });
  }

  const popularityOrder = [...tracks]
    .sort((a, b) => b.acceptedCount - a.acceptedCount || a.uri.localeCompare(b.uri))
    .map((t) => byUri.get(t.uri)!);

  const recencyOrder = [...tracks]
    .sort(
      (a, b) =>
        b.horizons.shortWeight - a.horizons.shortWeight ||
        b.lastPlayedMs - a.lastPlayedMs ||
        a.uri.localeCompare(b.uri),
    )
    .map((t) => byUri.get(t.uri)!);

  // Mirrors current production `src/tools/recommendations.ts` static history retrieval:
  // top tracks by `shortWeight * 3 + longWeight` + forgotten favorites
  const v3StaticOrder = [...tracks]
    .filter((t) => t.acceptedCount >= 2)
    .sort(
      (a, b) =>
        b.horizons.shortWeight * 3 +
        b.horizons.longWeight -
        (a.horizons.shortWeight * 3 + a.horizons.longWeight) ||
        a.uri.localeCompare(b.uri),
    )
    .map((t) => byUri.get(t.uri)!);

  const forgottenOrder = profile.music.forgottenFavoriteUris
    .map((uri) => byUri.get(uri))
    .filter((c): c is IMusicCandidate => Boolean(c));

  return {
    byCanonical,
    byUri,
    byArtistKey,
    popularityOrder,
    recencyOrder,
    v3StaticOrder,
    forgottenOrder,
  };
}

/**
 * Independently retrieves up to `maxCandidates` deduplicated candidates from the as-of-time catalog.
 * NEVER injects ground-truth targets.
 */
export function retrieveMusicCandidates(
  strategy: TRetrievalStrategyName,
  profile: IEngineProfileV3,
  catalog: IAsOfCatalogIndex,
  options: {
    recentPlays: IMusicSessionEvent[];
    nowMs: number;
    timeZone: string;
    maxCandidates: number;
    sequenceIndex?: SessionSequenceIndex;
    excludeCanonicals?: ReadonlySet<string>;
  },
): IRetrievedCandidate[] {
  const { recentPlays, nowMs, timeZone, maxCandidates, sequenceIndex, excludeCanonicals } = options;
  const map = new Map<string, IRetrievedCandidate>();

  const add = (cand: IMusicCandidate | undefined, channel: string, score: number): void => {
    if (!cand) return;
    const ck = buildCanonicalTrackKey(cand.title, cand.artist);
    if (!ck || excludeCanonicals?.has(ck)) return;
    const prev = map.get(ck);
    if (!prev) {
      map.set(ck, { candidate: cand, canonicalKey: ck, channels: [channel], retrievalScore: score });
    } else {
      if (!prev.channels.includes(channel)) prev.channels.push(channel);
      prev.retrievalScore += score;
    }
  };

  if (strategy === 'baseline_popularity') {
    for (let i = 0; i < catalog.popularityOrder.length && map.size < maxCandidates; i += 1) {
      add(catalog.popularityOrder[i], 'popularity', 1 / Math.log2(i + 2));
    }
    return [...map.values()].slice(0, maxCandidates);
  }

  if (strategy === 'baseline_recency_21d') {
    for (let i = 0; i < catalog.recencyOrder.length && map.size < maxCandidates; i += 1) {
      add(catalog.recencyOrder[i], 'recency_21d', 1 / Math.log2(i + 2));
    }
    return [...map.values()].slice(0, maxCandidates);
  }

  if (strategy === 'v3_static_pool') {
    // Reproduces current production V3 history pool (up to 200 forgotten + 600 static top tracks)
    const forgottenCap = Math.min(Math.round(maxCandidates * 0.25), 200);
    for (let i = 0; i < catalog.forgottenOrder.length && map.size < forgottenCap; i += 1) {
      add(catalog.forgottenOrder[i], 'v3_forgotten', 0.4 / Math.log2(i + 2));
    }
    for (let i = 0; i < catalog.v3StaticOrder.length && map.size < maxCandidates; i += 1) {
      add(catalog.v3StaticOrder[i], 'v3_static_top', 1.0 / Math.log2(i + 2));
    }
    return [...map.values()].slice(0, maxCandidates);
  }

  // ---- V4 Multi-Channel Context-Aware Independent Retrieval ----------------
  const positiveRecent = [...recentPlays]
    .filter((p) => (p.signal ?? 0.85) > 0.15)
    .sort((a, b) => b.playedAtMs - a.playedAtMs)
    .slice(0, 6);

  const sessionArtistKeys: string[] = [];
  const sessionTrackUris: string[] = [];
  for (const p of positiveRecent) {
    const ak = splitArtistCredits(p.artist, p.artists)[0];
    if (ak && !sessionArtistKeys.includes(ak)) sessionArtistKeys.push(ak);
    const ck = buildCanonicalTrackKey(p.title, p.artist);
    const uri = p.uri || profile.music.canonicalToUri[ck];
    if (uri && !sessionTrackUris.includes(uri)) sessionTrackUris.push(uri);
  }

  // Channel 1: Session Sequence Transitions (direct next-track & next-artist from sequence model)
  if (sequenceIndex && positiveRecent.length > 0) {
    const seqRet = sequenceIndex.retrieveNextCandidates(
      positiveRecent,
      nowMs,
      Math.max(40, Math.round(maxCandidates * 0.35)),
      20,
    );
    for (let i = 0; i < seqRet.trackCanonicalKeys.length; i += 1) {
      add(
        catalog.byCanonical.get(seqRet.trackCanonicalKeys[i]!),
        'seq_next_track',
        1.45 / Math.log2(i + 2),
      );
    }
    for (let aIdx = 0; aIdx < seqRet.artistKeys.length; aIdx += 1) {
      const tracks = catalog.byArtistKey.get(seqRet.artistKeys[aIdx]!) ?? [];
      const perArtist = aIdx < 5 ? 8 : 4;
      for (let t = 0; t < Math.min(perArtist, tracks.length); t += 1) {
        add(tracks[t], 'seq_next_artist', 1.15 / Math.log2(aIdx + t + 2));
      }
    }
  }

  // Channel 2: 1-hop & 2-hop Track Co-Listening Graph from active session
  const hop1Tracks = new Map<string, number>();
  for (let sIdx = 0; sIdx < sessionTrackUris.length; sIdx += 1) {
    const seedWeight = Math.pow(0.75, sIdx);
    const edges = profile.music.trackGraph[sessionTrackUris[sIdx]!] ?? [];
    for (const e of edges) {
      const w = seedWeight * e.weight;
      add(catalog.byUri.get(e.key), 'track_graph_1hop', 1.35 * w);
      hop1Tracks.set(e.key, (hop1Tracks.get(e.key) ?? 0) + w);
    }
  }
  const topHop1 = [...hop1Tracks.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  for (const [midUri, mw] of topHop1) {
    const edges = profile.music.trackGraph[midUri] ?? [];
    for (let i = 0; i < Math.min(6, edges.length); i += 1) {
      const e = edges[i]!;
      add(catalog.byUri.get(e.key), 'track_graph_2hop', 0.55 * mw * e.weight);
    }
  }

  // Channel 3: Active Session Artists + Artist Graph + Markov Transitions
  const expandedArtists = new Map<string, number>();
  for (let i = 0; i < sessionArtistKeys.length; i += 1) {
    const ak = sessionArtistKeys[i]!;
    const sw = Math.pow(0.78, i);
    expandedArtists.set(ak, (expandedArtists.get(ak) ?? 0) + sw * 1.4);
    for (const e of (profile.music.artistGraph[ak] ?? []).slice(0, 10)) {
      expandedArtists.set(e.key, (expandedArtists.get(e.key) ?? 0) + sw * e.weight);
    }
    for (const e of (profile.music.artistTransitions[ak] ?? []).slice(0, 8)) {
      expandedArtists.set(e.key, (expandedArtists.get(e.key) ?? 0) + sw * e.weight * 1.2);
    }
  }
  const topSessionArtists = [...expandedArtists.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 24);
  for (let aIdx = 0; aIdx < topSessionArtists.length; aIdx += 1) {
    const [ak, aw] = topSessionArtists[aIdx]!;
    const tracks = catalog.byArtistKey.get(ak) ?? [];
    const perArtist = aIdx < 4 ? 10 : aIdx < 12 ? 5 : 3;
    for (let t = 0; t < Math.min(perArtist, tracks.length); t += 1) {
      add(tracks[t], 'artist_graph_session', (0.95 * aw) / Math.log2(t + 2));
    }
  }

  // Channel 4: Circadian-matched Artists at Current Local Hour
  const local = getLocalTimeParts(nowMs, timeZone);
  const circadianArtists = Object.values(profile.music.artists)
    .filter((a) => a.acceptedCount >= 6)
    .map((a) => ({
      key: a.key,
      lift: computeCircadianLift(
        a.hourlyProfile,
        profile.music.globalHourlyProfile,
        local.hour,
        a.acceptedCount,
        6,
      ),
      support: Math.log1p(a.horizons.mediumWeight + a.horizons.shortWeight * 2),
    }))
    .filter((x) => x.lift > 0.12)
    .sort((a, b) => b.lift * b.support - a.lift * a.support)
    .slice(0, 12);
  for (const ca of circadianArtists) {
    const tracks = catalog.byArtistKey.get(ca.key) ?? [];
    for (let t = 0; t < Math.min(3, tracks.length); t += 1) {
      add(tracks[t], 'circadian', (0.45 * ca.lift) / Math.log2(t + 2));
    }
  }

  // Channel 5: Short-Term Momentum & Recency Rotation
  const recencyCap = Math.max(40, Math.round(maxCandidates * 0.4));
  for (let i = 0; i < Math.min(recencyCap, catalog.recencyOrder.length); i += 1) {
    add(catalog.recencyOrder[i], 'recency_rotation', 0.85 / Math.log2(i + 2));
  }

  // Channel 6: Long-Term Core Favorites & Rediscovery / Forgotten Favorites
  const coreCap = Math.max(40, Math.round(maxCandidates * 0.35));
  for (let i = 0; i < Math.min(coreCap, catalog.popularityOrder.length); i += 1) {
    add(catalog.popularityOrder[i], 'core_favorites', 0.65 / Math.log2(i + 2));
  }
  const rediscoverCap = Math.max(20, Math.round(maxCandidates * 0.2));
  for (let i = 0; i < Math.min(rediscoverCap, catalog.forgottenOrder.length); i += 1) {
    add(catalog.forgottenOrder[i], 'rediscovery', 0.50 / Math.log2(i + 2));
  }

  return [...map.values()]
    .sort((a, b) => b.retrievalScore - a.retrievalScore || a.canonicalKey.localeCompare(b.canonicalKey))
    .slice(0, maxCandidates);
}
