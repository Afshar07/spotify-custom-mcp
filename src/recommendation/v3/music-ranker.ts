// Portable V3 Adaptive Music Ranker.
// Combines multi-horizon Bayesian affinity, online session preference-shift detection,
// 2-hop Personalized PageRank graph diffusion, smoothed Markov transitions, circadian lift,
// forgotten-favorites rediscovery, Bayesian UCB exploration, and MMR diversity re-ranking.

import {
  buildCanonicalTrackKey,
  clampNumber,
  computeCircadianLift,
  getLocalTimeParts,
  roundNum,
  splitArtistCredits,
  tokenizeBilingual,
} from './normalize.js';
import { recordingUri } from './recording-identity.js';
import type {
  IEngineProfileV3,
  IMusicArtistProfile,
  IMusicCandidate,
  IMusicHorizonStats,
  IMusicProfile,
  IMusicRecommendationRequest,
  IMusicRecommendationResult,
  IMusicScoreBreakdown,
  IMusicSessionEvent,
  IMusicTrackProfile,
  IRankedMusicItem,
  ISessionShiftReport,
  ITasteCluster,
  TMusicBanditArm,
  TMusicRecommendationMode,
} from './types.js';

interface IModeWeights {
  trackAffinity: number;
  artistAffinity: number;
  momentumLift: number;
  graphDiffusion: number;
  markovTransition: number;
  clusterAlignment: number;
  circadianLift: number;
  rediscoveryBonus: number;
  explorationBonus: number;
  queryAlignment: number;
  recencyPenalty: number;
  skipPenalty: number;
  defaultLambda: number;
  defaultMaxPerArtist: number;
}

const MODE_WEIGHTS: Record<TMusicRecommendationMode, IModeWeights> = {
  adaptive: {
    trackAffinity: 0.44,
    artistAffinity: 0.30,
    momentumLift: 0.10,
    graphDiffusion: 0.22,
    markovTransition: 0.08,
    clusterAlignment: 0.06,
    circadianLift: 0.06,
    rediscoveryBonus: 0.0,
    explorationBonus: 0.01,
    queryAlignment: 0.22,
    recencyPenalty: 0.30,
    skipPenalty: 0.14,
    defaultLambda: 0.91,
    defaultMaxPerArtist: 2,
  },
  session_flow: {
    trackAffinity: 0.18,
    artistAffinity: 0.20,
    momentumLift: 0.05,
    graphDiffusion: 0.32,
    markovTransition: 0.20,
    clusterAlignment: 0.20,
    circadianLift: 0.04,
    rediscoveryBonus: 0.0,
    explorationBonus: 0.02,
    queryAlignment: 0.20,
    recencyPenalty: 0.55,
    skipPenalty: 0.14,
    defaultLambda: 0.86,
    defaultMaxPerArtist: 2,
  },
  rediscover: {
    trackAffinity: 0.24,
    artistAffinity: 0.16,
    momentumLift: 0.02,
    graphDiffusion: 0.10,
    markovTransition: 0.04,
    clusterAlignment: 0.06,
    circadianLift: 0.05,
    rediscoveryBonus: 0.45,
    explorationBonus: 0.03,
    queryAlignment: 0.18,
    recencyPenalty: 0.75,
    skipPenalty: 0.22,
    defaultLambda: 0.78,
    defaultMaxPerArtist: 2,
  },
  explore: {
    trackAffinity: 0.06,
    artistAffinity: 0.18,
    momentumLift: 0.12,
    graphDiffusion: 0.24,
    markovTransition: 0.08,
    clusterAlignment: 0.14,
    circadianLift: 0.05,
    rediscoveryBonus: 0.05,
    explorationBonus: 0.32,
    queryAlignment: 0.24,
    recencyPenalty: 0.55,
    skipPenalty: 0.18,
    defaultLambda: 0.68,
    defaultMaxPerArtist: 1,
  },
  deep_cuts: {
    trackAffinity: 0.10,
    artistAffinity: 0.34,
    momentumLift: 0.10,
    graphDiffusion: 0.18,
    markovTransition: 0.07,
    clusterAlignment: 0.12,
    circadianLift: 0.05,
    rediscoveryBonus: 0.12,
    explorationBonus: 0.24,
    queryAlignment: 0.20,
    recencyPenalty: 0.65,
    skipPenalty: 0.18,
    defaultLambda: 0.74,
    defaultMaxPerArtist: 2,
  },
};

function horizonAffinity(sum: number, weight: number, priorStrength: number): number {
  if (weight <= 0) return 0;
  return sum / (weight + priorStrength);
}

/**
 * Empirical Bayes hierarchical multi-horizon affinity in [-1, 1].
 * Anchors on medium (120d) + long (365d) posterior and applies a shrunk short-term
 * (21d) residual update so recent surges/skips adjust the estimate without artificially
 * penalizing tracks that have not been played in the last 21 days.
 */
export function computeMultiHorizonAffinity(h: IMusicHorizonStats, isArtist = false): number {
  const kShort = isArtist ? 2.5 : 1.8;
  const kMed = isArtist ? 3.2 : 2.6;
  const kLong = isArtist ? 4.2 : 3.2;

  const s = horizonAffinity(h.shortSum, h.shortWeight, kShort);
  const m = horizonAffinity(h.mediumSum, h.mediumWeight, kMed);
  const l = horizonAffinity(h.longSum, h.longWeight, kLong);

  const base = 0.64 * m + 0.36 * l;
  const shortConfidence = h.shortWeight / (h.shortWeight + (isArtist ? 3.5 : 2.5));
  const hierarchical = base + 0.30 * shortConfidence * (s - base);

  // Gentle log-support lift for proven positive favorites
  const posMass = Math.max(0, 0.45 * h.mediumSum + 0.35 * h.longSum + 0.20 * h.shortSum);
  const volumeLift =
    posMass > 0 && hierarchical > 0
      ? 0.10 * clampNumber(Math.log1p(posMass) / Math.log1p(isArtist ? 140 : 30), 0, 1)
      : 0;

  return clampNumber(hierarchical + volumeLift, -1, 1);
}

interface ISessionContextState {
  shift: ISessionShiftReport;
  sessionClusterDist: Map<string, number>;
  sessionArtistWeights: Map<string, number>;
  sessionTrackWeights: Map<string, number>;
  lastArtistKey: string | null;
  lastClusterId: string | null;
  recentTrackTimes: Map<string, number>;
  recentCanonicalTimes: Map<string, number>;
  sessionSkippedArtists: Map<string, number>;
}

function jensenShannonDivergence(p: Map<string, number>, q: Map<string, number>): number {
  const keys = new Set<string>([...p.keys(), ...q.keys()]);
  let jsd = 0;
  for (const key of keys) {
    const pv = p.get(key) ?? 0;
    const qv = q.get(key) ?? 0;
    const m = 0.5 * (pv + qv);
    if (pv > 1e-9 && m > 1e-9) jsd += 0.5 * pv * Math.log2(pv / m);
    if (qv > 1e-9 && m > 1e-9) jsd += 0.5 * qv * Math.log2(qv / m);
  }
  return clampNumber(jsd, 0, 1);
}

/**
 * Online Cluster & Artist Preference-Shift Detector.
 * Detects sustained mood shifts in the current session (e.g. pivoting from Persian hip-hop
 * to 90s rock/grunge) while remaining immune to isolated single shuffle skips.
 */
export function detectSessionShift(
  music: IMusicProfile,
  recentPlays: IMusicSessionEvent[],
  seedArtists: string[],
  seedTrackUris: string[],
  nowMs: number,
  mode: TMusicRecommendationMode,
): ISessionContextState {
  const clusterById = new Map<string, ITasteCluster>(music.clusters.map((c) => [c.id, c]));

  // Long-term prior cluster distribution P
  const priorClusterDist = new Map<string, number>();
  let totalClusterMass = 0;
  for (const c of music.clusters) {
    if (c.id === 'c_misc') continue;
    totalClusterMass += Math.max(0, c.totalMass);
  }
  if (totalClusterMass > 0) {
    for (const c of music.clusters) {
      if (c.id === 'c_misc') continue;
      priorClusterDist.set(c.id, Math.max(0, c.totalMass) / totalClusterMass);
    }
  }

  // Sort recent plays newest-first
  const orderedRecent = [...recentPlays].sort((a, b) => b.playedAtMs - a.playedAtMs);
  const recentTrackTimes = new Map<string, number>();
  const recentCanonicalTimes = new Map<string, number>();
  const sessionArtistWeights = new Map<string, number>();
  const sessionTrackWeights = new Map<string, number>();
  const sessionClusterMass = new Map<string, number>();

  // Count distinct recent confirmed skips per artist. A later positive
  // listen resets the temporary penalty; never modify the learned profile.
  const artistSkipTracks = new Map<string, Set<string>>();
  const acceptedArtists = new Set<string>();
  let positiveEvents = 0;
  let lastArtistKey: string | null = null;
  let lastClusterId: string | null = null;

  for (let idx = 0; idx < orderedRecent.length; idx += 1) {
    const ev = orderedRecent[idx]!;
    const canonical = buildCanonicalTrackKey(ev.title, ev.artist);
    if (ev.uri && !recentTrackTimes.has(ev.uri)) {
      recentTrackTimes.set(ev.uri, ev.playedAtMs);
    }
    if (!recentCanonicalTimes.has(canonical)) {
      recentCanonicalTimes.set(canonical, ev.playedAtMs);
    }

    const signal = ev.signal ?? 0.85;
    const ageMin = Math.max(0, (nowMs - ev.playedAtMs) / 60_000);
    const primary = splitArtistCredits(ev.artist, ev.artists)[0];
    if (mode === 'session_flow' && primary && ageMin <= 30) {
      if (signal > 0.35) acceptedArtists.add(primary);
      else if (signal <= -0.4 && !acceptedArtists.has(primary)) {
        const skipped = artistSkipTracks.get(primary) ?? new Set<string>();
        skipped.add(recordingUri(music, ev) ?? canonical);
        artistSkipTracks.set(primary, skipped);
      }
    }
    if (signal <= 0.15) continue; // Ignore skips in positive session anchors

    positiveEvents += 1;
    const timeWeight = Math.exp(-ageMin / 90);
    const posWeight = Math.pow(0.80, idx);
    const w = clampNumber(signal, 0.2, 1.0) * (0.45 * timeWeight + 0.55 * posWeight);

    const artistKeys = splitArtistCredits(ev.artist, ev.artists);
    const primaryArtist = artistKeys[0];
    if (primaryArtist) {
      if (!lastArtistKey) {
        lastArtistKey = primaryArtist;
        lastClusterId = music.artists[primaryArtist]?.clusterId ?? null;
      }
      sessionArtistWeights.set(primaryArtist, (sessionArtistWeights.get(primaryArtist) ?? 0) + w);
      for (let i = 1; i < artistKeys.length; i += 1) {
        const collab = artistKeys[i]!;
        sessionArtistWeights.set(collab, (sessionArtistWeights.get(collab) ?? 0) + w * 0.45);
      }

      const artistProf = music.artists[primaryArtist];
      if (artistProf && artistProf.clusterWeights.length > 0) {
        for (const cw of artistProf.clusterWeights) {
          if (cw.clusterId === 'c_misc') continue;
          sessionClusterMass.set(cw.clusterId, (sessionClusterMass.get(cw.clusterId) ?? 0) + w * cw.weight);
        }
      }
    }

    const resolvedUri = music.recordingIdentity ? recordingUri(music, ev) ?? ev.uri : ev.uri || music.canonicalToUri[canonical];
    if (resolvedUri) {
      sessionTrackWeights.set(resolvedUri, (sessionTrackWeights.get(resolvedUri) ?? 0) + w);
    }
  }

  // Incorporate explicit user seed artists & tracks with strong anchor weight
  for (const seed of seedArtists) {
    for (const key of splitArtistCredits(seed)) {
      sessionArtistWeights.set(key, (sessionArtistWeights.get(key) ?? 0) + 1.15);
      if (!lastArtistKey) lastArtistKey = key;
      const artistProf = music.artists[key];
      if (artistProf) {
        if (!lastClusterId && artistProf.clusterId !== 'c_misc') lastClusterId = artistProf.clusterId;
        for (const cw of artistProf.clusterWeights) {
          if (cw.clusterId === 'c_misc') continue;
          sessionClusterMass.set(cw.clusterId, (sessionClusterMass.get(cw.clusterId) ?? 0) + 1.15 * cw.weight);
        }
      }
    }
  }

  for (const rawUri of seedTrackUris) {
    const uri = recordingUri(music, {uri: rawUri}) ?? rawUri;
    sessionTrackWeights.set(uri, (sessionTrackWeights.get(uri) ?? 0) + 1.25);
    const trackProf = music.tracks[uri];
    if (trackProf) {
      const primary = trackProf.artistKeys[0];
      if (primary) {
        sessionArtistWeights.set(primary, (sessionArtistWeights.get(primary) ?? 0) + 0.9);
        if (!lastArtistKey) lastArtistKey = primary;
      }
    }
  }

  // Normalize session cluster distribution Q
  const sessionClusterDist = new Map<string, number>();
  const totalSessionClusterMass = [...sessionClusterMass.values()].reduce((a, b) => a + b, 0);
  if (totalSessionClusterMass > 0) {
    for (const [cid, mass] of sessionClusterMass) {
      sessionClusterDist.set(cid, mass / totalSessionClusterMass);
    }
  }

  // Dominant cluster and dominant artists
  let dominantClusterId: string | null = null;
  let dominantClusterShare = 0;
  for (const [cid, share] of sessionClusterDist) {
    if (share > dominantClusterShare) {
      dominantClusterShare = share;
      dominantClusterId = cid;
    }
  }

  const dominantArtists = [...sessionArtistWeights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([key]) => music.artists[key]?.name ?? key);

  const hasExplicitSeeds = seedArtists.length > 0 || seedTrackUris.length > 0;
  const clusterDivergence =
    sessionClusterDist.size > 0 && priorClusterDist.size > 0
      ? jensenShannonDivergence(priorClusterDist, sessionClusterDist)
      : 0;

  // Shift triggers when we have >= 2 positive session anchors (or explicit seeds)
  // AND meaningful divergence or concentrated session theme
  const evidenceGate = hasExplicitSeeds
    ? 1.0
    : clampNumber((positiveEvents - 1) / 3, 0, 1);

  const rawMagnitude = hasExplicitSeeds
    ? clampNumber(0.55 + 0.45 * clusterDivergence, 0, 1)
    : clampNumber(
        evidenceGate * (0.65 * Math.min(1, clusterDivergence / 0.48) + 0.35 * dominantClusterShare),
        0,
        1,
      );

  const detected =
    (hasExplicitSeeds && (sessionArtistWeights.size > 0 || sessionTrackWeights.size > 0)) ||
    (positiveEvents >= 2 && (clusterDivergence >= 0.16 || dominantClusterShare >= 0.58));

  const baseSessionWeight = mode === 'session_flow' ? 0.58 : 0.18;
  const sessionWeight = detected
    ? clampNumber(baseSessionWeight + 0.44 * rawMagnitude, 0.25, 0.72)
    : clampNumber(baseSessionWeight * (positiveEvents > 0 ? 1.0 : 0.3), 0.05, 0.35);

  const dominantClusterLabel = dominantClusterId ? (clusterById.get(dominantClusterId)?.label ?? null) : null;
  const summary = detected
    ? dominantClusterLabel
      ? `Active mood shift toward ${dominantClusterLabel} (divergence ${roundNum(clusterDivergence, 2)}, session weight ${Math.round(sessionWeight * 100)}%).`
      : `Active session focus around ${dominantArtists.slice(0, 2).join(', ')} (session weight ${Math.round(sessionWeight * 100)}%).`
    : positiveEvents > 0
      ? `Steady session blending into baseline taste (${positiveEvents} recent accepted plays).`
      : 'No active session context; ranking by multi-horizon taste, recent momentum, and time-of-day.';

  return {
    shift: {
      detected,
      magnitude: roundNum(rawMagnitude, 4),
      sessionWeight: roundNum(sessionWeight, 4),
      dominantClusterId,
      dominantClusterLabel,
      dominantArtists,
      clusterDivergence: roundNum(clusterDivergence, 4),
      summary,
    },
    sessionClusterDist,
    sessionArtistWeights,
    sessionTrackWeights,
    lastArtistKey,
    lastClusterId,
    recentTrackTimes,
    recentCanonicalTimes,
    sessionSkippedArtists: new Map([...artistSkipTracks].map(([artist, tracks]) => [artist, tracks.size])),
  };
}

/**
 * Computes 2-hop Personalized PageRank-style diffusion from active session tracks & artists.
 */
function computeGraphDiffusionMaps(
  music: IMusicProfile,
  sessionTrackWeights: Map<string, number>,
  sessionArtistWeights: Map<string, number>,
): { trackDiffusion: Map<string, number>; artistDiffusion: Map<string, number> } {
  const trackDiffusion = new Map<string, number>();
  const artistDiffusion = new Map<string, number>();

  // Track graph: 1-hop (1.0) + 2-hop (0.38)
  const seedTrackTotal = [...sessionTrackWeights.values()].reduce((a, b) => a + b, 0);
  if (seedTrackTotal > 0) {
    const hop1 = new Map<string, number>();
    for (const [seedUri, sw] of sessionTrackWeights) {
      const normW = sw / seedTrackTotal;
      const neighbors = music.trackGraph[seedUri];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        const contrib = normW * edge.weight;
        trackDiffusion.set(edge.key, (trackDiffusion.get(edge.key) ?? 0) + contrib);
        hop1.set(edge.key, (hop1.get(edge.key) ?? 0) + contrib);
      }
    }
    for (const [midUri, mw] of hop1) {
      if (mw < 0.04) continue;
      const neighbors = music.trackGraph[midUri];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        if (sessionTrackWeights.has(edge.key)) continue;
        trackDiffusion.set(edge.key, (trackDiffusion.get(edge.key) ?? 0) + 0.38 * mw * edge.weight);
      }
    }
  }

  // Artist graph: 1-hop (1.0) + 2-hop (0.40) + self-affinity (0.55 for same artist different track)
  const seedArtistTotal = [...sessionArtistWeights.values()].reduce((a, b) => a + b, 0);
  if (seedArtistTotal > 0) {
    const hop1 = new Map<string, number>();
    for (const [seedArtist, sw] of sessionArtistWeights) {
      const normW = sw / seedArtistTotal;
      artistDiffusion.set(seedArtist, (artistDiffusion.get(seedArtist) ?? 0) + 0.55 * normW);
      const neighbors = music.artistGraph[seedArtist];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        const contrib = normW * edge.weight;
        artistDiffusion.set(edge.key, (artistDiffusion.get(edge.key) ?? 0) + contrib);
        hop1.set(edge.key, (hop1.get(edge.key) ?? 0) + contrib);
      }
    }
    for (const [midArtist, mw] of hop1) {
      if (mw < 0.04) continue;
      const neighbors = music.artistGraph[midArtist];
      if (!neighbors) continue;
      for (const edge of neighbors) {
        artistDiffusion.set(edge.key, (artistDiffusion.get(edge.key) ?? 0) + 0.40 * mw * edge.weight);
      }
    }
  }

  // Soft-cap both diffusion maps into [0, 1]
  for (const [k, v] of trackDiffusion) {
    trackDiffusion.set(k, clampNumber(Math.tanh(v * 2.1), 0, 1));
  }
  for (const [k, v] of artistDiffusion) {
    artistDiffusion.set(k, clampNumber(Math.tanh(v * 1.9), 0, 1));
  }

  return { trackDiffusion, artistDiffusion };
}

function computeVibeQueryAlignment(
  candidate: IMusicCandidate,
  artistProf: IMusicArtistProfile | undefined,
  clusterLabel: string | null,
  queryTokens: string[],
): number {
  const hint = clampNumber(candidate.queryHint ?? 0, 0, 1);
  if (queryTokens.length === 0) return hint;

  const haystackTokens = new Set([
    ...tokenizeBilingual(candidate.title),
    ...tokenizeBilingual(candidate.artist),
    ...tokenizeBilingual(candidate.album ?? ''),
    ...tokenizeBilingual(clusterLabel ?? ''),
    ...(artistProf ? tokenizeBilingual(artistProf.name) : []),
  ]);

  if (haystackTokens.size === 0) return hint;
  let hits = 0;
  for (const qt of queryTokens) {
    if (haystackTokens.has(qt)) {
      hits += 1;
    } else {
      for (const ht of haystackTokens) {
        if (ht.startsWith(qt) || qt.startsWith(ht)) {
          hits += 0.65;
          break;
        }
      }
    }
  }
  const lexical = clampNumber(hits / queryTokens.length, 0, 1);
  return clampNumber(Math.max(lexical, 0.7 * lexical + 0.3 * hint), 0, 1);
}

interface IScoredCandidateInternal {
  candidate: IMusicCandidate;
  canonicalKey: string;
  primaryArtistKey: string;
  artistKeys: string[];
  clusterId: string | null;
  clusterLabel: string | null;
  banditArm: TMusicBanditArm;
  breakdown: IMusicScoreBreakdown;
  primaryReason: string;
  reasons: string[];
}

function pairSimilarityForMmr(
  a: IScoredCandidateInternal,
  b: IScoredCandidateInternal,
  music: IMusicProfile,
): number {
  if (a.primaryArtistKey && a.primaryArtistKey === b.primaryArtistKey) {
    return 1.0;
  }
  // Shared collaborator artist
  for (const ak of a.artistKeys) {
    if (b.artistKeys.includes(ak)) return 0.70;
  }
  // Gentle graph proximity penalty so diversity separates near-duplicates without breaking session flow
  const edges = music.artistGraph[a.primaryArtistKey];
  if (edges) {
    const edge = edges.find((e) => e.key === b.primaryArtistKey);
    if (edge) return clampNumber(0.32 * edge.weight, 0, 0.35);
  }
  // Very light cluster penalty so active-mood clusters aren't pushed out of the top-10
  if (a.clusterId && b.clusterId && a.clusterId === b.clusterId && a.clusterId !== 'c_misc') {
    return 0.12;
  }
  return 0;
}

function classifyBanditArm(
  b: IMusicScoreBreakdown,
  trackProf: IMusicTrackProfile | undefined,
  mode: TMusicRecommendationMode,
): TMusicBanditArm {
  if (mode === 'rediscover' || b.rediscoveryBonus >= 0.40) return 'rediscover';
  if (b.graphDiffusion + b.markovTransition >= 0.42 && b.clusterAlignment >= 0.25) return 'session_flow';
  if (!trackProf || trackProf.acceptedCount <= 1 || b.explorationBonus >= 0.48) return 'explore';
  return 'exploit';
}

function buildMusicReasons(
  b: IMusicScoreBreakdown,
  trackProf: IMusicTrackProfile | undefined,
  artistProf: IMusicArtistProfile | undefined,
  clusterLabel: string | null,
  localHour: number,
  shift: ISessionShiftReport,
  asOfMs: number,
): { primaryReason: string; reasons: string[] } {
  const candidates: Array<{ score: number; text: string }> = [];

  if (b.rediscoveryBonus >= 0.28 && trackProf) {
    const dormantDays = Math.round((asOfMs - trackProf.lastPlayedMs) / 86_400_000);
    candidates.push({
      score: b.rediscoveryBonus * 1.4,
      text: `Forgotten favorite: ${trackProf.acceptedCount} past listens, unplayed for ${dormantDays} days`,
    });
  }
  if (b.graphDiffusion >= 0.24) {
    candidates.push({
      score: b.graphDiffusion * (shift.detected ? 1.35 : 1.05),
      text: shift.dominantArtists.length > 0
        ? `Strong co-listening match with your current session (${shift.dominantArtists.slice(0, 2).join(', ')})`
        : 'Strongly linked in your personal co-listening graph',
    });
  }
  if (b.markovTransition >= 0.16) {
    candidates.push({
      score: b.markovTransition * 1.3,
      text: 'Natural next-track transition from what you just played',
    });
  }
  if (b.momentumLift >= 0.24 && artistProf && artistProf.momentumRatio > 1.25) {
    candidates.push({
      score: b.momentumLift * 1.15,
      text: `Surging artist in your recent listening (${artistProf.momentumRatio.toFixed(1)}x recent momentum)`,
    });
  }
  if (b.trackAffinity >= 0.35 && trackProf) {
    candidates.push({
      score: b.trackAffinity * 1.1,
      text: `Proven track favorite (${trackProf.acceptedCount} completed/sustained listens)`,
    });
  }
  if (b.artistAffinity >= 0.30 && artistProf) {
    candidates.push({
      score: b.artistAffinity * 0.95,
      text: `High-affinity artist (${artistProf.acceptedCount} accepted plays across ${artistProf.uniqueTracks} tracks)`,
    });
  }
  if (b.clusterAlignment >= 0.35 && clusterLabel) {
    candidates.push({
      score: b.clusterAlignment * 0.9,
      text: `Fits your active taste cluster (${clusterLabel})`,
    });
  }
  if (b.circadianLift >= 0.22) {
    const period =
      localHour >= 5 && localHour < 12
        ? 'morning'
        : localHour >= 12 && localHour < 17
          ? 'afternoon'
          : localHour >= 17 && localHour < 22
            ? 'evening'
            : 'late-night';
    candidates.push({
      score: b.circadianLift * 0.85,
      text: `Matches your typical ${period} listening vibe`,
    });
  }
  if (b.explorationBonus >= 0.42 && (!trackProf || trackProf.acceptedCount <= 1)) {
    candidates.push({
      score: b.explorationBonus * 0.95,
      text: artistProf
        ? `Under-played discovery from an artist/cluster you like`
        : 'Fresh exploration pick aligned with your taste graph',
    });
  }
  if (b.queryAlignment >= 0.45) {
    candidates.push({
      score: b.queryAlignment * 1.25,
      text: 'Directly matches your requested vibe/query',
    });
  }

  candidates.sort((a, b2) => b2.score - a.score);
  const reasons = candidates.slice(0, 3).map((c) => c.text);
  if (reasons.length === 0) {
    reasons.push('Balanced fit across your overall music taste profile');
  }
  return { primaryReason: reasons[0]!, reasons };
}

/**
 * Ranks music candidates using the V3 Adaptive Listening Engine.
 */
export function rankMusicCandidates(
  profile: IEngineProfileV3,
  request: IMusicRecommendationRequest,
): IMusicRecommendationResult {
  const music = profile.music;
  const mode: TMusicRecommendationMode = request.mode ?? 'adaptive';
  const limit = clampNumber(request.limit ?? 15, 1, 500);
  const nowMs = request.nowMs ?? Math.max(Date.now(), profile.asOfMs);
  const timeZone = request.timeZone ?? profile.timeZone ?? 'UTC';
  const local = getLocalTimeParts(nowMs, timeZone);

  const weights = MODE_WEIGHTS[mode];
  const diversityLambda = clampNumber(request.diversityLambda ?? weights.defaultLambda, 0.3, 1.0);
  const maxPerArtist = Math.max(1, request.maxPerArtist ?? weights.defaultMaxPerArtist);
  const cooldownMs = Math.max(0, (request.recencyCooldownHours ?? 4) * 3_600_000);

  const excluded = new Set<string>(request.excludeUris ?? []);
  const excludedRecordings = new Set([...excluded].map(uri => recordingUri(music, {uri}) ?? uri));
  if (request.currentlyPlayingUri) {
    excluded.add(request.currentlyPlayingUri);
    excludedRecordings.add(recordingUri(music, {uri: request.currentlyPlayingUri}) ?? request.currentlyPlayingUri);
  }

  const sessionCtx = detectSessionShift(
    music,
    request.recentPlays ?? [],
    request.seedArtists ?? [],
    request.seedTrackUris ?? [],
    nowMs,
    mode,
  );

  const { trackDiffusion, artistDiffusion } = computeGraphDiffusionMaps(
    music,
    sessionCtx.sessionTrackWeights,
    sessionCtx.sessionArtistWeights,
  );

  const clusterById = new Map<string, ITasteCluster>(music.clusters.map((c) => [c.id, c]));
  const queryTokens = tokenizeBilingual(request.vibeQuery ?? '');
  const totalLogObs = Math.log(Math.max(10, music.acceptedInteractions + 2));

  // Shift-adaptive weight scaling: boost session graph/Markov/cluster signals additively
  // when a sustained shift is detected without discarding proven track/artist taste.
  const sw = sessionCtx.shift.sessionWeight;
  const shiftBoost = sessionCtx.shift.detected ? 1 + 0.85 * sw : 0.80 + 0.45 * sw;
  const priorScale =
    mode === 'session_flow' && sessionCtx.shift.detected ? 1 - 0.25 * sw : 1.0;

  const scoredByCanonical = new Map<string, IScoredCandidateInternal>();
  const canonicalForRecording = new Map<string, string>();

  for (const candidate of request.candidates) {
    if (!candidate.uri || excluded.has(candidate.uri)) continue;

    const artistKeys = splitArtistCredits(candidate.artist, candidate.artists);
    const primaryArtistKey = artistKeys[0] ?? '';
    const canonicalKey = buildCanonicalTrackKey(candidate.title, candidate.artist);

    // Recording evidence is already aggregated. Legacy compact profiles retain their prior lookup behavior.
    const canonicalUri = music.recordingIdentity ? recordingUri(music, candidate) : (music.tracks[candidate.uri] ? candidate.uri : music.canonicalToUri[canonicalKey]);
    if (canonicalUri && excludedRecordings.has(canonicalUri)) continue;
    const trackProf = canonicalUri ? music.tracks[canonicalUri] : undefined;
    // Deep Cuts is for personally underplayed recordings, not familiar favorites.
    if (mode === 'deep_cuts' && trackProf && trackProf.acceptedCount > 2) continue;
    const artistProf = primaryArtistKey ? music.artists[primaryArtistKey] : undefined;

    // 1. Multi-horizon track affinity
    const trackAffinity = trackProf ? computeMultiHorizonAffinity(trackProf.horizons, false) : 0;

    // 2. Multi-horizon artist affinity (primary + collaborators)
    let artistAffinity = artistProf ? computeMultiHorizonAffinity(artistProf.horizons, true) : 0;
    if (artistKeys.length > 1) {
      let collabSum = 0;
      let collabCount = 0;
      for (let i = 1; i < artistKeys.length; i += 1) {
        const collabProf = music.artists[artistKeys[i]!];
        if (collabProf) {
          collabSum += computeMultiHorizonAffinity(collabProf.horizons, true);
          collabCount += 1;
        }
      }
      if (collabCount > 0) {
        artistAffinity = 0.75 * artistAffinity + 0.25 * (collabSum / collabCount);
      }
    }

    // 3. Recent momentum lift (catches surging artists/clusters like Dec 2026 rock wave)
    const artistMomentum = artistProf ? clampNumber(Math.log2(artistProf.momentumRatio) / 2.2, -0.5, 1) : 0;
    const primaryCluster = artistProf ? clusterById.get(artistProf.clusterId) : undefined;
    const clusterMomentum = primaryCluster
      ? clampNumber(Math.log2(primaryCluster.momentumRatio) / 2.2, -0.5, 1)
      : 0;
    const momentumLift = clampNumber(0.70 * artistMomentum + 0.30 * clusterMomentum, -0.5, 1);

    // 4. 2-hop graph diffusion from active session
    const td = trackDiffusion.get(candidate.uri) ?? (canonicalUri ? (trackDiffusion.get(canonicalUri) ?? 0) : 0);
    const ad = artistDiffusion.get(primaryArtistKey) ?? 0;
    const graphDiffusion = clampNumber(0.58 * td + 0.42 * ad, 0, 1);

    // 5. First-order smoothed Markov transition from last played artist & cluster
    let markovArtist = 0;
    if (sessionCtx.lastArtistKey && primaryArtistKey) {
      const edges = music.artistTransitions[sessionCtx.lastArtistKey];
      const match = edges?.find((e) => e.key === primaryArtistKey);
      if (match) markovArtist = clampNumber(match.weight * 3.5, 0, 1);
    }
    let markovCluster = 0;
    if (sessionCtx.lastClusterId && primaryCluster && primaryCluster.id !== 'c_misc') {
      const cEdges = music.clusterTransitions[sessionCtx.lastClusterId];
      const cMatch = cEdges?.find((e) => e.key === primaryCluster.id);
      if (cMatch) markovCluster = clampNumber(cMatch.weight * 2.0, 0, 1);
    }
    const markovTransition = clampNumber(0.72 * markovArtist + 0.28 * markovCluster, 0, 1);

    // 6. Soft cluster alignment with active session
    let clusterAlignment = 0;
    if (sessionCtx.sessionClusterDist.size > 0 && artistProf && artistProf.clusterWeights.length > 0) {
      let dot = 0;
      for (const cw of artistProf.clusterWeights) {
        dot += cw.weight * (sessionCtx.sessionClusterDist.get(cw.clusterId) ?? 0);
      }
      clusterAlignment = clampNumber(dot * 1.4, 0, 1);
    }

    // 7. Smooth 24-hour circadian + weekend lift
    const artistCircadian = computeCircadianLift(
      artistProf?.hourlyProfile,
      music.globalHourlyProfile,
      local.hour,
      artistProf?.acceptedCount ?? 0,
      5,
    );
    const clusterCircadian = computeCircadianLift(
      primaryCluster?.hourlyProfile,
      music.globalHourlyProfile,
      local.hour,
      primaryCluster ? Math.round(primaryCluster.totalMass) : 0,
      8,
    );
    const weekendLift =
      artistProf && artistProf.acceptedCount >= 8
        ? clampNumber(
            (local.isWeekend
              ? artistProf.weekendShare - music.globalWeekendShare
              : music.globalWeekendShare - artistProf.weekendShare) * 1.8,
            -0.35,
            0.35,
          )
        : 0;
    const circadianLift = clampNumber(0.55 * artistCircadian + 0.30 * clusterCircadian + 0.15 * weekendLift, -1, 1);

    // 8. Forgotten Favorites rediscovery bonus
    const rediscoveryBonus = trackProf?.dormancyScore ?? 0;

    // 9. Bayesian Beta-Bernoulli UCB exploration bonus
    // Rewards under-tested tracks that are anchored to a liked artist, graph edge, or cluster
    const trackEvidence = trackProf ? trackProf.alpha + trackProf.beta : 3.0;
    const ucbUncertainty = clampNumber(Math.sqrt((1.2 * totalLogObs) / trackEvidence) / 2.2, 0, 1);
    const anchorSupport = clampNumber(
      Math.max(
        0,
        0.45 * Math.max(0, artistAffinity) +
          0.35 * graphDiffusion +
          0.20 * Math.max(0, momentumLift),
      ),
      0,
      1,
    );
    const deepCutBoost =
      mode === 'deep_cuts' && artistProf && artistProf.acceptedCount >= 5 && (!trackProf || trackProf.acceptedCount <= 2)
        ? 0.45
        : 0;
    const noveltyGate = !trackProf || trackProf.acceptedCount <= 2 ? 1.0 : 0.25;
    const explorationBonus = clampNumber(
      noveltyGate * ucbUncertainty * (0.28 + 0.72 * anchorSupport) + deepCutBoost,
      0,
      1,
    );

    // 10. Vibe / text query alignment
    const queryAlignment = computeVibeQueryAlignment(
      candidate,
      artistProf,
      primaryCluster?.label ?? null,
      queryTokens,
    );

    // 11. Recency cooldown penalty (live session + historical lastPlayedMs)
    const lastSessionTs =
      sessionCtx.recentTrackTimes.get(candidate.uri) ??
      sessionCtx.recentCanonicalTimes.get(canonicalKey) ??
      0;
    const lastHistTs = trackProf?.lastPlayedMs ?? 0;
    const lastPlayedTs = Math.max(lastSessionTs, lastHistTs);
    let recencyPenalty = 0;
    if (lastPlayedTs > 0 && cooldownMs > 0) {
      const ageSincePlay = Math.max(0, nowMs - lastPlayedTs);
      if (ageSincePlay < cooldownMs) {
        recencyPenalty = Math.exp(-ageSincePlay / (cooldownMs * 0.38));
      } else if (mode === 'rediscover' && ageSincePlay < 60 * 86_400_000) {
        // In rediscover mode, strongly penalize anything played in the last 60 days
        recencyPenalty = clampNumber(1 - ageSincePlay / (60 * 86_400_000), 0, 1);
      }
    }

    // 12. Calibrated skip penalty for consistently rejected tracks
    let skipPenalty = 0;
    if (trackProf && trackProf.playCount >= 4) {
      const acceptPost = trackProf.alpha / (trackProf.alpha + trackProf.beta);
      if (acceptPost < 0.36) {
        skipPenalty = clampNumber((0.36 - acceptPost) / 0.36, 0, 1);
      }
    }

    if (mode === 'session_flow' && primaryArtistKey) {
      const confirmedSkips = sessionCtx.sessionSkippedArtists.get(primaryArtistKey) ?? 0;
      if (confirmedSkips >= 2) skipPenalty = Math.max(skipPenalty, Math.min(0.35, 0.12 * (confirmedSkips - 1)));
    }
    const exploreW = request.explorationWeight ?? weights.explorationBonus;

    const rawRelevance =
      weights.trackAffinity * priorScale * trackAffinity +
      weights.artistAffinity * priorScale * artistAffinity +
      weights.momentumLift * momentumLift +
      weights.graphDiffusion * shiftBoost * graphDiffusion +
      weights.markovTransition * shiftBoost * markovTransition +
      weights.clusterAlignment * shiftBoost * clusterAlignment +
      weights.circadianLift * circadianLift +
      weights.rediscoveryBonus * rediscoveryBonus +
      exploreW * explorationBonus +
      weights.queryAlignment * queryAlignment -
      weights.recencyPenalty * recencyPenalty -
      weights.skipPenalty * skipPenalty;

    const breakdown: IMusicScoreBreakdown = {
      trackAffinity: roundNum(trackAffinity, 4),
      artistAffinity: roundNum(artistAffinity, 4),
      momentumLift: roundNum(momentumLift, 4),
      graphDiffusion: roundNum(graphDiffusion, 4),
      markovTransition: roundNum(markovTransition, 4),
      clusterAlignment: roundNum(clusterAlignment, 4),
      circadianLift: roundNum(circadianLift, 4),
      rediscoveryBonus: roundNum(rediscoveryBonus, 4),
      explorationBonus: roundNum(explorationBonus, 4),
      queryAlignment: roundNum(queryAlignment, 4),
      recencyPenalty: roundNum(recencyPenalty, 4),
      skipPenalty: roundNum(skipPenalty, 4),
      mmrDiversityAdjustment: 0,
      rawRelevance: roundNum(rawRelevance, 4),
      finalScore: roundNum(rawRelevance, 4),
    };

    const clusterId = primaryCluster?.id ?? null;
    const clusterLabel = primaryCluster?.label ?? null;
    const banditArm = classifyBanditArm(breakdown, trackProf, mode);
    const { primaryReason, reasons } = buildMusicReasons(
      breakdown,
      trackProf,
      artistProf,
      clusterLabel,
      local.hour,
      sessionCtx.shift,
      nowMs,
    );

    const recordingKey = canonicalUri ?? (candidate.isrc ? 'isrc:' + candidate.isrc : undefined);
    const dedupeKey = (recordingKey && canonicalForRecording.get(recordingKey)) || canonicalKey;
    if (recordingKey) canonicalForRecording.set(recordingKey, dedupeKey);
    const existing = scoredByCanonical.get(dedupeKey);
    if (!existing || breakdown.rawRelevance > existing.breakdown.rawRelevance) {
      scoredByCanonical.set(dedupeKey, {
        candidate,
        canonicalKey,
        primaryArtistKey,
        artistKeys,
        clusterId,
        clusterLabel,
        banditArm,
        breakdown,
        primaryReason,
        reasons,
      });
    }
  }

  // Sort pool by raw relevance and apply MMR diversity re-ranking over the top slate (up to 25 positions)
  // while appending remaining eligible items in relevance order for fast sub-2ms scoring.
  const pool = [...scoredByCanonical.values()].sort(
    (a, b) => b.breakdown.rawRelevance - a.breakdown.rawRelevance || a.candidate.uri.localeCompare(b.candidate.uri),
  );
  const mmrTargetCount = Math.min(limit, 25);
  const rerankPool = pool.slice(0, Math.min(pool.length, Math.max(mmrTargetCount * 4, 80)));

  const maxRel = rerankPool[0]?.breakdown.rawRelevance ?? 1;
  const minRel = rerankPool[rerankPool.length - 1]?.breakdown.rawRelevance ?? 0;
  const relSpan = Math.max(0.25, maxRel - minRel);

  const selected: IScoredCandidateInternal[] = [];
  const artistCounts = new Map<string, number>();
  const usedUris = new Set<string>();

  while (selected.length < mmrTargetCount && usedUris.size < rerankPool.length) {
    let bestIdx = -1;
    let bestMmr = -Infinity;
    let bestDiversityAdj = 0;

    const prevArtistKey = selected.length > 0 ? selected[selected.length - 1]!.primaryArtistKey : null;

    for (let i = 0; i < rerankPool.length; i += 1) {
      const item = rerankPool[i]!;
      if (usedUris.has(item.candidate.uri)) continue;
      const currentArtistCount = artistCounts.get(item.primaryArtistKey) ?? 0;
      if (item.primaryArtistKey && currentArtistCount >= maxPerArtist) continue;

      const normRel = (item.breakdown.rawRelevance - minRel) / relSpan;
      let maxSim = 0;
      for (const chosen of selected) {
        const sim = pairSimilarityForMmr(item, chosen, music);
        if (sim > maxSim) maxSim = sim;
      }

      // Discourage back-to-back tracks from the exact same artist for smoother listening flow
      const backToBackPenalty =
        prevArtistKey && item.primaryArtistKey === prevArtistKey ? 0.12 : 0;

      const diversityAdj = -((1 - diversityLambda) * maxSim + backToBackPenalty);
      const mmrScore = diversityLambda * normRel + diversityAdj;

      if (mmrScore > bestMmr) {
        bestMmr = mmrScore;
        bestIdx = i;
        bestDiversityAdj = diversityAdj;
      }
    }

    // Enforce maxPerArtist strictly when no eligible candidate remains
    if (bestIdx === -1) {
      break;
    }

    const chosen = rerankPool[bestIdx]!;
    usedUris.add(chosen.candidate.uri);
    if (chosen.primaryArtistKey) {
      artistCounts.set(chosen.primaryArtistKey, (artistCounts.get(chosen.primaryArtistKey) ?? 0) + 1);
    }

    chosen.breakdown.mmrDiversityAdjustment = roundNum(bestDiversityAdj, 4);
    chosen.breakdown.finalScore = roundNum(chosen.breakdown.rawRelevance + bestDiversityAdj * 0.15, 4);
    selected.push(chosen);
  }

  // Append remaining items beyond top-25 MMR slate in relevance order (still enforcing maxPerArtist)
  if (selected.length < limit) {
    for (const item of pool) {
      if (selected.length >= limit) break;
      if (usedUris.has(item.candidate.uri)) continue;
      const currentArtistCount = artistCounts.get(item.primaryArtistKey) ?? 0;
      if (item.primaryArtistKey && currentArtistCount >= maxPerArtist) continue;
      usedUris.add(item.candidate.uri);
      if (item.primaryArtistKey) {
        artistCounts.set(item.primaryArtistKey, currentArtistCount + 1);
      }
      selected.push(item);
    }
  }

  const recommendations: IRankedMusicItem[] = selected.map((item, idx) => ({
    rank: idx + 1,
    candidate: item.candidate,
    canonicalKey: item.canonicalKey,
    clusterId: item.clusterId,
    clusterLabel: item.clusterLabel,
    banditArm: item.banditArm,
    score: item.breakdown.finalScore,
    breakdown: item.breakdown,
    primaryReason: item.primaryReason,
    reasons: item.reasons,
  }));

  return {
    mode,
    asOfMs: nowMs,
    localHour: local.hour,
    isWeekend: local.isWeekend,
    candidateCount: request.candidates.length,
    deduplicatedCount: scoredByCanonical.size,
    shift: sessionCtx.shift,
    recommendations,
  };
}
