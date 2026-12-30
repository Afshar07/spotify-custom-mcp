// Portable V3 Music Taste Profile Trainer.
// Transforms raw archive + observer music interactions into multi-horizon Bayesian
// preferences, sparse shrunk PPMI+cosine co-listening graphs, deterministic latent
// taste clusters, smoothed Markov transitions, circadian curves, and rediscovery indices.

import {
  buildCanonicalTrackKey,
  clampNumber,
  exponentialDecay,
  getLocalTimeParts,
  roundNum,
  smoothHourlyHistogram,
  splitArtistCredits,
} from './normalize.js';
import { aggregateRecordingIdentities, makeRecordingIndex } from './recording-identity.js';
import type {
  IMusicArtistProfile,
  IMusicHorizonStats,
  IMusicInteraction,
  IMusicProfile,
  IMusicTrackProfile,
  ISparseNeighbor,
  ITasteCluster,
} from './types.js';

export interface IMusicProfileBuildOptions {
  asOfMs?: number;
  timeZone?: string;
  /** Session split gap in minutes (default 30). */
  sessionGapMinutes?: number;
  /** Maximum tracks to retain in serialized profile (default 8000). */
  maxTracks?: number;
  /** Maximum artists to retain in serialized profile (default 3000). */
  maxArtists?: number;
  /** Top-K neighbors per track in co-listening graph (default 14). */
  maxTrackNeighbors?: number;
  /** Top-K neighbors per artist in co-listening graph (default 18). */
  maxArtistNeighbors?: number;
}

export interface IScoredMusicSignal {
  /** Polarity in [-1, 1]. */
  signal: number;
  /** Confidence/evidence weight in [0, 1.35]. */
  weight: number;
  accepted: boolean;
  skipped: boolean;
  intentional: boolean;
}

const SHORT_HALF_LIFE_DAYS = 21;
const MEDIUM_HALF_LIFE_DAYS = 120;
const LONG_HALF_LIFE_DAYS = 365;
const GRAPH_HALF_LIFE_DAYS = 365;

const BETA_PRIOR_ALPHA = 1.5;
const BETA_PRIOR_BETA = 1.5;

/**
 * Calibrated implicit feedback scorer for both Spotify Extended History (`archive`)
 * and Android Session Observer (`observer`) music plays.
 * Explicitly accounts for shuffle-heavy fast skipping vs intentional selection.
 */
export function scoreMusicInteraction(event: IMusicInteraction): IScoredMusicSignal {
  const ms = Math.max(0, event.msPlayed || 0);
  const durationMs = event.durationMs && event.durationMs > 15_000 ? event.durationMs : undefined;
  const ratio = durationMs ? clampNumber(ms / durationMs, 0, 1.2) : null;
  const reasonStart = (event.reasonStart ?? '').toLowerCase();
  const reasonEnd = (event.reasonEnd ?? '').toLowerCase();
  const isShuffle = event.shuffle === true;
  const isExplicitSkip = event.skipped === true || reasonEnd === 'fwdbtn';
  const intentional =
    reasonStart === 'clickrow' ||
    reasonStart === 'playbtn' ||
    reasonStart === 'backbtn' ||
    (event.shuffle === false && ms >= 30_000);

  const sourceScale =
    event.source === 'observer'
      ? clampNumber(event.confidence ?? 0.85, 0.35, 1.0)
      : 1.0;

  // Completed play
  if (reasonEnd === 'trackdone' || (ratio !== null && ratio >= 0.80 && ms >= 30_000)) {
    const bonus = reasonStart === 'clickrow' ? 0.22 : reasonStart === 'backbtn' ? 0.14 : 0;
    return {
      signal: 1.0,
      weight: roundNum((1.0 + bonus) * sourceScale, 4),
      accepted: true,
      skipped: false,
      intentional,
    };
  }

  // Strong sustained engagement
  if (ms >= 90_000 || (ratio !== null && ratio >= 0.60 && ms >= 35_000)) {
    const baseSignal = isExplicitSkip ? 0.65 : 0.88;
    const baseWeight = intentional ? 1.05 : 0.9;
    return {
      signal: baseSignal,
      weight: roundNum(baseWeight * sourceScale, 4),
      accepted: true,
      skipped: false,
      intentional,
    };
  }

  // Moderate engagement (e.g. switched context/endplay after listening ~45-90s)
  if (ms >= 45_000 || (ratio !== null && ratio >= 0.38 && ms >= 28_000)) {
    const baseSignal = isExplicitSkip ? 0.25 : 0.62;
    return {
      signal: baseSignal,
      weight: roundNum(0.72 * sourceScale, 4),
      accepted: !isExplicitSkip || ms >= 60_000,
      skipped: isExplicitSkip && ms < 60_000,
      intentional,
    };
  }

  // Short-to-medium skip (12s - 45s)
  if (ms >= 12_000) {
    if (isExplicitSkip) {
      return {
        signal: isShuffle ? -0.45 : -0.72,
        weight: roundNum((isShuffle ? 0.55 : 0.82) * sourceScale, 4),
        accepted: false,
        skipped: true,
        intentional: false,
      };
    }
    // Non-skip short listen (e.g. paused/logout/observer partial capture)
    return {
      signal: 0.22,
      weight: roundNum(0.35 * sourceScale, 4),
      accepted: false,
      skipped: false,
      intentional,
    };
  }

  // Fast skip (< 12s)
  if (isExplicitSkip) {
    // Shuffle fast-skips are very common (70k+ in shuffle-heavy libraries): gentle negative
    // so a skipped track in the wrong mood doesn't erase strong historical affinity.
    const signal = isShuffle ? -0.34 : -0.68;
    const weight = isShuffle ? 0.34 : 0.68;
    return {
      signal,
      weight: roundNum(weight * sourceScale, 4),
      accepted: false,
      skipped: true,
      intentional: false,
    };
  }

  // Ultra-short accidental / transient start (< 12s, not explicitly skipped)
  return {
    signal: 0,
    weight: roundNum(0.08 * sourceScale, 4),
    accepted: false,
    skipped: false,
    intentional: false,
  };
}

interface IMutableTrackAcc {
  uri: string;
  canonicalKey: string;
  title: string;
  artist: string;
  artistKeys: string[];
  album?: string;
  durationMs?: number;
  horizons: IMusicHorizonStats;
  alpha: number;
  beta: number;
  playCount: number;
  acceptedCount: number;
  skipCount: number;
  intentionalCount: number;
  days: Set<string>;
  weeks: Set<string>;
  firstPlayedMs: number;
  lastPlayedMs: number;
}

interface IMutableArtistAcc {
  key: string;
  name: string;
  horizons: IMusicHorizonStats;
  alpha: number;
  beta: number;
  playCount: number;
  acceptedCount: number;
  skipCount: number;
  intentionalCount: number;
  uniqueTracks: Set<string>;
  days: Set<string>;
  firstPlayedMs: number;
  lastPlayedMs: number;
  hourlyCounts: number[];
  weekendMass: number;
  totalMass: number;
}

interface IAcceptedSessionPlay {
  uri: string;
  primaryArtistKey: string;
  artistKeys: string[];
  timestampMs: number;
  recencyWeight: number;
}

function createEmptyHorizons(): IMusicHorizonStats {
  return {
    shortSum: 0,
    shortWeight: 0,
    mediumSum: 0,
    mediumWeight: 0,
    longSum: 0,
    longWeight: 0,
  };
}

function addHorizonEvidence(
  horizons: IMusicHorizonStats,
  signal: number,
  weight: number,
  dShort: number,
  dMedium: number,
  dLong: number,
): void {
  const ws = weight * dShort;
  const wm = weight * dMedium;
  const wl = weight * dLong;
  horizons.shortSum += signal * ws;
  horizons.shortWeight += ws;
  horizons.mediumSum += signal * wm;
  horizons.mediumWeight += wm;
  horizons.longSum += signal * wl;
  horizons.longWeight += wl;
}

function roundHorizons(h: IMusicHorizonStats): IMusicHorizonStats {
  return {
    shortSum: roundNum(h.shortSum, 4),
    shortWeight: roundNum(h.shortWeight, 4),
    mediumSum: roundNum(h.mediumSum, 4),
    mediumWeight: roundNum(h.mediumWeight, 4),
    longSum: roundNum(h.longSum, 4),
    longWeight: roundNum(h.longWeight, 4),
  };
}

function computeDormancyScore(track: IMutableTrackAcc, asOfMs: number): number {
  if (track.acceptedCount < 4 || track.days.size < 3 || track.weeks.size < 2) {
    return 0;
  }
  const dormantDays = (asOfMs - track.lastPlayedMs) / 86_400_000;
  if (dormantDays < 75) return 0;

  const acceptancePosterior = track.alpha / (track.alpha + track.beta);
  if (acceptancePosterior < 0.56) return 0;

  // Depth score in [0, 1] combining accepted plays and distinct weeks
  const depth =
    0.55 * clampNumber(Math.log1p(track.acceptedCount) / Math.log1p(35), 0, 1) +
    0.45 * clampNumber(Math.log1p(track.weeks.size) / Math.log1p(16), 0, 1);

  // Smooth rediscovery curve peaking around 180-650 days dormant, gently tapering after 3+ years
  const rampUp = clampNumber((dormantDays - 75) / 140, 0, 1);
  const gentleDecay = dormantDays > 730 ? Math.exp(-(dormantDays - 730) / 1800) : 1;
  const quality = clampNumber((acceptancePosterior - 0.5) / 0.45, 0, 1);

  return roundNum(clampNumber(depth * rampUp * gentleDecay * quality, 0, 1), 4);
}

/**
 * Builds a sparse shrunk PPMI + cosine graph from symmetric weighted co-occurrence counts.
 */
function buildSparseCoGraph(
  coCounts: Map<string, Map<string, number>>,
  coRawCounts: Map<string, Map<string, number>>,
  nodeDegrees: Map<string, number>,
  totalPairMass: number,
  topK: number,
  shrinkK: number,
  allowedKeys?: Set<string>,
): Record<string, ISparseNeighbor[]> {
  const graph: Record<string, ISparseNeighbor[]> = {};
  if (totalPairMass <= 0) return graph;

  for (const [src, neighbors] of coCounts) {
    if (allowedKeys && !allowedKeys.has(src)) continue;
    const degSrc = nodeDegrees.get(src) ?? 0;
    if (degSrc <= 0) continue;

    const rawMap = coRawCounts.get(src);
    const scored: ISparseNeighbor[] = [];

    for (const [dst, coWeight] of neighbors) {
      if (dst === src) continue;
      if (allowedKeys && !allowedKeys.has(dst)) continue;
      const degDst = nodeDegrees.get(dst) ?? 0;
      if (degDst <= 0 || coWeight <= 0) continue;

      const rawCount = rawMap?.get(dst) ?? 1;
      if (rawCount < 2 && coWeight < 1.2) continue;

      const pmi = Math.max(0, Math.log((coWeight * totalPairMass) / (degSrc * degDst)));
      const pmiNorm = pmi / (pmi + 2.2);
      const cosine = coWeight / Math.sqrt(degSrc * degDst);
      const shrink = coWeight / (coWeight + shrinkK);
      const weight = clampNumber(shrink * (0.55 * pmiNorm + 0.45 * cosine), 0, 1);

      if (weight >= 0.03) {
        scored.push({
          key: dst,
          weight: roundNum(weight, 4),
          count: rawCount,
        });
      }
    }

    if (scored.length > 0) {
      scored.sort((a, b) => b.weight - a.weight || b.count - a.count || a.key.localeCompare(b.key));
      graph[src] = scored.slice(0, topK);
    }
  }

  return graph;
}

/**
 * Builds first-order smoothed Markov transitions from consecutive accepted items.
 */
function buildMarkovTransitions(
  transWeights: Map<string, Map<string, number>>,
  transRawCounts: Map<string, Map<string, number>>,
  topK: number,
  smoothingPrior = 2.0,
  allowedKeys?: Set<string>,
): Record<string, ISparseNeighbor[]> {
  const transitions: Record<string, ISparseNeighbor[]> = {};

  for (const [src, targets] of transWeights) {
    if (allowedKeys && !allowedKeys.has(src)) continue;
    let totalOut = 0;
    for (const [dst, w] of targets) {
      if (allowedKeys && !allowedKeys.has(dst)) continue;
      totalOut += w;
    }
    if (totalOut <= 0) continue;

    const rawMap = transRawCounts.get(src);
    const list: ISparseNeighbor[] = [];
    for (const [dst, w] of targets) {
      if (dst === src) continue;
      if (allowedKeys && !allowedKeys.has(dst)) continue;
      const prob = w / (totalOut + smoothingPrior);
      const count = rawMap?.get(dst) ?? 1;
      if (prob >= 0.015) {
        list.push({
          key: dst,
          weight: roundNum(clampNumber(prob, 0, 1), 4),
          count,
        });
      }
    }

    if (list.length > 0) {
      list.sort((a, b) => b.weight - a.weight || b.count - a.count || a.key.localeCompare(b.key));
      transitions[src] = list.slice(0, topK);
    }
  }

  return transitions;
}

/**
 * Deterministic weighted label propagation on the artist co-listening graph.
 * Uses hub-damping (`1 / sqrt(clusterSize)`) so the largest cluster never swallows
 * distinct taste worlds (e.g. Persian rap vs US rap vs Alt-rock vs Electronic).
 */
function discoverTasteClusters(
  artists: Record<string, IMusicArtistProfile>,
  artistGraph: Record<string, ISparseNeighbor[]>,
  globalWeekendShare: number,
): {
  clusters: ITasteCluster[];
  artistClusterMap: Map<string, { primary: string; soft: Array<{ clusterId: string; weight: number }> }>;
} {
  // Rank artists by accepted engagement mass
  const rankedArtistKeys = Object.values(artists)
    .filter((a) => a.acceptedCount >= 2)
    .sort((a, b) => b.horizons.longWeight - a.horizons.longWeight || a.key.localeCompare(b.key))
    .map((a) => a.key);

  if (rankedArtistKeys.length === 0) {
    return { clusters: [], artistClusterMap: new Map() };
  }

  // Initialize each node with its own label
  const labels = new Map<string, string>();
  const labelCounts = new Map<string, number>();
  for (const key of rankedArtistKeys) {
    labels.set(key, key);
    labelCounts.set(key, 1);
  }

  // 16 deterministic iterations with gentle inverse-size damping to preserve distinct sub-communities
  for (let iter = 0; iter < 16; iter += 1) {
    let changed = 0;
    for (const key of rankedArtistKeys) {
      const neighbors = artistGraph[key];
      if (!neighbors || neighbors.length === 0) continue;

      const currentLabel = labels.get(key)!;
      const votes = new Map<string, number>();
      // Small self-inertia keeps well-connected seeds stable
      votes.set(currentLabel, 0.16);

      for (const edge of neighbors) {
        const neighborLabel = labels.get(edge.key);
        if (!neighborLabel) continue;
        const size = Math.max(1, labelCounts.get(neighborLabel) ?? 1);
        // Sub-linear hub penalty keeps communities balanced and semantically coherent
        const damping = 1 / Math.pow(size, 0.28);
        votes.set(neighborLabel, (votes.get(neighborLabel) ?? 0) + edge.weight * damping);
      }

      let bestLabel = currentLabel;
      let bestScore = -1;
      for (const [lbl, score] of votes) {
        if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && lbl < bestLabel)) {
          bestScore = score;
          bestLabel = lbl;
        }
      }

      if (bestLabel !== currentLabel) {
        labelCounts.set(currentLabel, Math.max(0, (labelCounts.get(currentLabel) ?? 1) - 1));
        labelCounts.set(bestLabel, (labelCounts.get(bestLabel) ?? 0) + 1);
        labels.set(key, bestLabel);
        changed += 1;
      }
    }
    if (changed === 0) break;
  }

  // Group artists by raw label
  const rawGroups = new Map<string, string[]>();
  for (const [artistKey, lbl] of labels) {
    const arr = rawGroups.get(lbl);
    if (arr) arr.push(artistKey);
    else rawGroups.set(lbl, [artistKey]);
  }

  // Sort groups by total decayed engagement mass and cap at top 14 meaningful clusters
  const scoredGroups = [...rawGroups.entries()]
    .map(([lbl, members]) => {
      const mass = members.reduce((acc, k) => acc + (artists[k]?.horizons.longWeight ?? 0), 0);
      return { lbl, members, mass };
    })
    .sort((a, b) => b.mass - a.mass || b.members.length - a.members.length);

  const majorLabels = new Set<string>();
  for (const group of scoredGroups) {
    if (majorLabels.size >= 14) break;
    if (group.members.length >= 2 || (majorLabels.size < 4 && group.mass >= 8)) {
      majorLabels.add(group.lbl);
    }
  }
  if (majorLabels.size === 0 && scoredGroups.length > 0) {
    majorLabels.add(scoredGroups[0]!.lbl);
  }

  // Assign stable cluster IDs (c0, c1, ...)
  const rawLabelToClusterId = new Map<string, string>();
  let idx = 0;
  for (const group of scoredGroups) {
    if (majorLabels.has(group.lbl)) {
      rawLabelToClusterId.set(group.lbl, `c${idx}`);
      idx += 1;
    }
  }

  // Fold minor/orphan groups into their strongest connected major cluster, or fallback `c_misc`
  const finalPrimary = new Map<string, string>();
  const allArtistKeys = Object.keys(artists);
  for (const artistKey of allArtistKeys) {
    const rawLbl = labels.get(artistKey);
    if (rawLbl && rawLabelToClusterId.has(rawLbl)) {
      finalPrimary.set(artistKey, rawLabelToClusterId.get(rawLbl)!);
      continue;
    }

    // Look at neighbors to find strongest connected major cluster
    const neighbors = artistGraph[artistKey] ?? [];
    const clusterVotes = new Map<string, number>();
    for (const edge of neighbors) {
      const nLbl = labels.get(edge.key);
      const cid = nLbl ? rawLabelToClusterId.get(nLbl) : undefined;
      if (cid) {
        clusterVotes.set(cid, (clusterVotes.get(cid) ?? 0) + edge.weight);
      }
    }
    let bestCid = 'c_misc';
    let bestVote = 0;
    for (const [cid, vote] of clusterVotes) {
      if (vote > bestVote) {
        bestVote = vote;
        bestCid = cid;
      }
    }
    finalPrimary.set(artistKey, bestCid);
  }

  // Compute soft cluster memberships (self + neighbor distribution)
  const artistClusterMap = new Map<
    string,
    { primary: string; soft: Array<{ clusterId: string; weight: number }> }
  >();
  for (const artistKey of allArtistKeys) {
    const primary = finalPrimary.get(artistKey) ?? 'c_misc';
    const weights = new Map<string, number>();
    weights.set(primary, 0.55);

    const neighbors = artistGraph[artistKey] ?? [];
    let neighborTotal = 0;
    for (const edge of neighbors) {
      const cid = finalPrimary.get(edge.key);
      if (!cid || cid === 'c_misc') continue;
      neighborTotal += edge.weight;
    }
    if (neighborTotal > 0) {
      for (const edge of neighbors) {
        const cid = finalPrimary.get(edge.key);
        if (!cid || cid === 'c_misc') continue;
        weights.set(cid, (weights.get(cid) ?? 0) + 0.45 * (edge.weight / neighborTotal));
      }
    }

    const totalW = [...weights.values()].reduce((a, b) => a + b, 0) || 1;
    const soft = [...weights.entries()]
      .map(([clusterId, w]) => ({ clusterId, weight: roundNum(w / totalW, 4) }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 3);

    artistClusterMap.set(artistKey, { primary: soft[0]?.clusterId ?? primary, soft });
  }

  // Aggregate cluster metadata
  const clusterMembers = new Map<string, IMusicArtistProfile[]>();
  for (const artist of Object.values(artists)) {
    const assignment = artistClusterMap.get(artist.key);
    const cid = assignment?.primary ?? 'c_misc';
    const arr = clusterMembers.get(cid);
    if (arr) arr.push(artist);
    else clusterMembers.set(cid, [artist]);
  }

  let totalShortAll = 0;
  let totalLongAll = 0;
  for (const artist of Object.values(artists)) {
    totalShortAll += Math.max(0, artist.horizons.shortWeight);
    totalLongAll += Math.max(0, artist.horizons.longWeight);
  }

  const clusters: ITasteCluster[] = [];
  for (const [cid, members] of clusterMembers) {
    if (cid === 'c_misc' && members.length < 2) continue;
    members.sort((a, b) => b.horizons.longWeight - a.horizons.longWeight || b.acceptedCount - a.acceptedCount);
    const topNames = members.slice(0, 3).map((m) => m.name);
    const totalMass = members.reduce((acc, m) => acc + Math.max(0, m.horizons.longWeight), 0);
    const shortMass = members.reduce((acc, m) => acc + Math.max(0, m.horizons.shortWeight), 0);

    const shortShare = totalShortAll > 0 ? shortMass / totalShortAll : 0;
    const longShare = totalLongAll > 0 ? totalMass / totalLongAll : 0;
    const momentumRatio =
      longShare > 0.002 ? clampNumber((shortShare + 0.01) / (longShare + 0.01), 0.25, 4.0) : 1.0;

    // Weighted circadian profile for the cluster
    const hourly = new Array<number>(24).fill(0);
    let wkWeighted = 0;
    let wkDenom = 0;
    for (const m of members) {
      const w = Math.max(0.1, m.acceptedCount);
      for (let h = 0; h < 24; h += 1) {
        hourly[h]! += (m.hourlyProfile[h] ?? 1 / 24) * w;
      }
      wkWeighted += m.weekendShare * w;
      wkDenom += w;
    }
    const hourlySum = hourly.reduce((a, b) => a + b, 0) || 1;
    const normalizedHourly = hourly.map((v) => roundNum(v / hourlySum, 5));

    clusters.push({
      id: cid,
      label: cid === 'c_misc' ? `Eclectic (${topNames.slice(0, 2).join(' · ')})` : topNames.join(' · '),
      topArtists: members.slice(0, 6).map((m) => m.name),
      artistCount: members.length,
      totalMass: roundNum(totalMass, 3),
      momentumRatio: roundNum(momentumRatio, 3),
      hourlyProfile: normalizedHourly,
      weekendShare: roundNum(wkDenom > 0 ? wkWeighted / wkDenom : globalWeekendShare, 4),
    });
  }

  clusters.sort((a, b) => {
    if (a.id === 'c_misc') return 1;
    if (b.id === 'c_misc') return -1;
    return b.totalMass - a.totalMass;
  });

  return { clusters, artistClusterMap };
}

/**
 * Trains the complete V3 Music Profile from raw archive + observer music interactions.
 */
export function buildMusicProfile(
  interactions: IMusicInteraction[],
  options: IMusicProfileBuildOptions = {},
): IMusicProfile {
  const timeZone = options.timeZone ?? 'UTC';
  const sessionGapMs = (options.sessionGapMinutes ?? 30) * 60_000;
  const maxTracks = options.maxTracks ?? 15_000;
  const maxArtists = options.maxArtists ?? 4_000;
  const maxTrackNeighbors = options.maxTrackNeighbors ?? 14;
  const maxArtistNeighbors = options.maxArtistNeighbors ?? 18;

  if (interactions.length === 0) {
    return {
      totalInteractions: 0,
      acceptedInteractions: 0,
      uniqueTracks: 0,
      uniqueArtists: 0,
      globalHourlyProfile: new Array<number>(24).fill(roundNum(1 / 24, 5)),
      globalWeekendShare: 0.2857,
      tracks: {},
      canonicalToUri: {},
      artists: {},
      clusters: [],
      trackGraph: {},
      artistGraph: {},
      artistTransitions: {},
      clusterTransitions: {},
      forgottenFavoriteUris: [],
    };
  }

  // Chronological sort for deterministic sessionization & transitions
  const sorted = [...interactions].sort((a, b) => a.timestampMs - b.timestampMs);
  const asOfMs = options.asOfMs ?? sorted[sorted.length - 1]!.timestampMs;

  const identity = aggregateRecordingIdentities(sorted, asOfMs);
  const trackMap = new Map<string, IMutableTrackAcc>();
  const artistMap = new Map<string, IMutableArtistAcc>();
  const globalHourlyRaw = new Array<number>(24).fill(0);
  let globalWeekendMass = 0;
  let globalTotalMass = 0;
  let acceptedInteractions = 0;

  // Sessions of accepted plays for co-listening graphs and Markov transitions
  const sessions: IAcceptedSessionPlay[][] = [];
  let currentSession: IAcceptedSessionPlay[] = [];
  let currentSessionTrackCounts = new Map<string, number>();
  let lastTimestampMs = -Infinity;
  let lastSessionId: string | undefined;

  for (const event of sorted) {
    if (!event.uri || !event.artist) continue;
    if (event.timestampMs > asOfMs + 60_000) continue; // strict temporal guard for backtests

    const isNewSession =
      event.timestampMs - lastTimestampMs > sessionGapMs ||
      (event.sessionId !== undefined && lastSessionId !== undefined && event.sessionId !== lastSessionId);

    if (isNewSession) {
      if (currentSession.length > 0) {
        sessions.push(currentSession);
        currentSession = [];
      }
      currentSessionTrackCounts = new Map();
    }
    lastTimestampMs = event.timestampMs;
    lastSessionId = event.sessionId;

    const artistKeys = splitArtistCredits(event.artist, event.artists);
    if (artistKeys.length === 0) continue;
    const primaryArtistKey = artistKeys[0]!;
    const uri = identity.representative.get(event.uri) ?? event.uri;
    const canonicalKey = buildCanonicalTrackKey(event.title, event.artist);

    const scored = scoreMusicInteraction(event);
    const repeatNum = (currentSessionTrackCounts.get(uri) ?? 0) + 1;
    currentSessionTrackCounts.set(uri, repeatNum);
    // Diminishing repeat weight inside a single session prevents loop distortion
    const sessionRepeatDamping = 1 / Math.sqrt(repeatNum);
    const effectiveWeight = scored.weight * sessionRepeatDamping;

    const ageMs = Math.max(0, asOfMs - event.timestampMs);
    const dShort = exponentialDecay(ageMs, SHORT_HALF_LIFE_DAYS);
    const dMedium = exponentialDecay(ageMs, MEDIUM_HALF_LIFE_DAYS);
    const dLong = exponentialDecay(ageMs, LONG_HALF_LIFE_DAYS);
    const local = getLocalTimeParts(event.timestampMs, timeZone);

    // Update Track accumulator
    let tAcc = trackMap.get(uri);
    if (!tAcc) {
      tAcc = {
        uri,
        canonicalKey,
        title: event.title,
        artist: event.artist,
        artistKeys,
        album: event.album,
        durationMs: identity.durations.get(uri) ?? event.durationMs,
        horizons: createEmptyHorizons(),
        alpha: BETA_PRIOR_ALPHA,
        beta: BETA_PRIOR_BETA,
        playCount: 0,
        acceptedCount: 0,
        skipCount: 0,
        intentionalCount: 0,
        days: new Set(),
        weeks: new Set(),
        firstPlayedMs: event.timestampMs,
        lastPlayedMs: event.timestampMs,
      };
      trackMap.set(uri, tAcc);
    } else {
      if (event.uri === uri) {
        tAcc.title = event.title;
        tAcc.artist = event.artist;
        tAcc.artistKeys = artistKeys;
        tAcc.canonicalKey = canonicalKey;
        if (event.album) tAcc.album = event.album;
      }
      if (!tAcc.durationMs && event.durationMs) tAcc.durationMs = event.durationMs;
      if (!tAcc.album && event.album) tAcc.album = event.album;
      if (event.timestampMs < tAcc.firstPlayedMs) tAcc.firstPlayedMs = event.timestampMs;
      if (event.timestampMs > tAcc.lastPlayedMs) tAcc.lastPlayedMs = event.timestampMs;
    }

    tAcc.playCount += 1;
    if (scored.accepted) {
      tAcc.acceptedCount += 1;
      acceptedInteractions += 1;
    }
    if (scored.skipped) tAcc.skipCount += 1;
    if (scored.intentional) tAcc.intentionalCount += 1;
    tAcc.days.add(local.dayKey);
    tAcc.weeks.add(local.weekKey);

    addHorizonEvidence(tAcc.horizons, scored.signal, effectiveWeight, dShort, dMedium, dLong);
    // Beta posterior updated with long-horizon decayed positive/negative evidence
    const betaWeight = effectiveWeight * (0.35 + 0.65 * dLong);
    if (scored.signal > 0) {
      tAcc.alpha += scored.signal * betaWeight;
    } else if (scored.signal < 0) {
      tAcc.beta += Math.abs(scored.signal) * betaWeight;
    }

    // Update Artist accumulators (primary artist gets 1.0 share, collaborators get 0.45 share)
    for (let i = 0; i < artistKeys.length; i += 1) {
      const aKey = artistKeys[i]!;
      const creditShare = i === 0 ? 1.0 : 0.45;
      const aWeight = effectiveWeight * creditShare;

      let aAcc = artistMap.get(aKey);
      if (!aAcc) {
        const displayName =
          event.artists?.[i]?.trim() ||
          (i === 0 ? event.artist.split(/,|;|feat\.|ft\./i)[0]?.trim() || event.artist : aKey);
        aAcc = {
          key: aKey,
          name: displayName,
          horizons: createEmptyHorizons(),
          alpha: BETA_PRIOR_ALPHA,
          beta: BETA_PRIOR_BETA,
          playCount: 0,
          acceptedCount: 0,
          skipCount: 0,
          intentionalCount: 0,
          uniqueTracks: new Set(),
          days: new Set(),
          firstPlayedMs: event.timestampMs,
          lastPlayedMs: event.timestampMs,
          hourlyCounts: new Array<number>(24).fill(0),
          weekendMass: 0,
          totalMass: 0,
        };
        artistMap.set(aKey, aAcc);
      } else {
        if (event.timestampMs < aAcc.firstPlayedMs) aAcc.firstPlayedMs = event.timestampMs;
        if (event.timestampMs > aAcc.lastPlayedMs) aAcc.lastPlayedMs = event.timestampMs;
      }

      aAcc.playCount += 1;
      if (scored.accepted) aAcc.acceptedCount += 1;
      if (scored.skipped) aAcc.skipCount += 1;
      if (scored.intentional) aAcc.intentionalCount += 1;
      aAcc.uniqueTracks.add(uri);
      aAcc.days.add(local.dayKey);
      addHorizonEvidence(aAcc.horizons, scored.signal, aWeight, dShort, dMedium, dLong);

      const artistBetaW = aWeight * (0.35 + 0.65 * dLong);
      if (scored.signal > 0) {
        aAcc.alpha += scored.signal * artistBetaW;
      } else if (scored.signal < 0) {
        aAcc.beta += Math.abs(scored.signal) * artistBetaW;
      }

      if (scored.accepted && creditShare >= 0.9) {
        const circadianW = 0.35 + 0.65 * dLong;
        aAcc.hourlyCounts[local.hour]! += circadianW;
        aAcc.totalMass += circadianW;
        if (local.isWeekend) aAcc.weekendMass += circadianW;
      }
    }

    if (scored.accepted) {
      const circadianW = 0.35 + 0.65 * dLong;
      globalHourlyRaw[local.hour]! += circadianW;
      globalTotalMass += circadianW;
      if (local.isWeekend) globalWeekendMass += circadianW;

      currentSession.push({
        uri,
        primaryArtistKey,
        artistKeys,
        timestampMs: event.timestampMs,
        recencyWeight: 0.25 + 0.75 * exponentialDecay(ageMs, GRAPH_HALF_LIFE_DAYS),
      });
    }
  }

  if (currentSession.length > 0) {
    sessions.push(currentSession);
  }

  const globalHourlyProfile = smoothHourlyHistogram(globalHourlyRaw, 1.5, 1.5);
  const globalWeekendShare =
    globalTotalMass > 0 ? roundNum(globalWeekendMass / globalTotalMass, 4) : 0.2857;

  // Prune tracks & artists to configured caps prioritizing engagement & recency
  const sortedTracks = [...trackMap.values()].sort((a, b) => {
    const scoreA = a.acceptedCount * 3 + a.horizons.longWeight + a.horizons.shortWeight * 4 + a.playCount * 0.1;
    const scoreB = b.acceptedCount * 3 + b.horizons.longWeight + b.horizons.shortWeight * 4 + b.playCount * 0.1;
    return scoreB - scoreA || b.lastPlayedMs - a.lastPlayedMs;
  });
  const keptTracks = sortedTracks.slice(0, maxTracks);
  const allowedTrackUris = new Set(keptTracks.map((t) => t.uri));

  const sortedArtists = [...artistMap.values()].sort((a, b) => {
    const scoreA = a.acceptedCount * 3 + a.horizons.longWeight + a.horizons.shortWeight * 4 + a.playCount * 0.1;
    const scoreB = b.acceptedCount * 3 + b.horizons.longWeight + b.horizons.shortWeight * 4 + b.playCount * 0.1;
    return scoreB - scoreA || b.lastPlayedMs - a.lastPlayedMs;
  });
  const keptArtists = sortedArtists.slice(0, maxArtists);
  const allowedArtistKeys = new Set(keptArtists.map((a) => a.key));

  // Global short vs long engagement ratio for calibrated artist momentumRatio
  let sumShortArtist = 0;
  let sumLongArtist = 0;
  for (const a of keptArtists) {
    sumShortArtist += Math.max(0, a.horizons.shortWeight);
    sumLongArtist += Math.max(0, a.horizons.longWeight);
  }

  // Finalize Track profiles and canonicalToUri index
  const tracks: Record<string, IMusicTrackProfile> = {};
  const canonicalToUri: Record<string, string> = {};
  const canonicalBestScore = new Map<string, number>();

  for (const t of keptTracks) {
    const dormancyScore = computeDormancyScore(t, asOfMs);
    tracks[t.uri] = {
      uri: t.uri,
      canonicalKey: t.canonicalKey,
      title: t.title,
      artist: t.artist,
      artistKeys: t.artistKeys,
      ...(t.album ? { album: t.album } : {}),
      ...(t.durationMs ? { durationMs: t.durationMs } : {}),
      horizons: roundHorizons(t.horizons),
      alpha: roundNum(t.alpha, 3),
      beta: roundNum(t.beta, 3),
      playCount: t.playCount,
      acceptedCount: t.acceptedCount,
      skipCount: t.skipCount,
      intentionalCount: t.intentionalCount,
      distinctDays: t.days.size,
      distinctWeeks: t.weeks.size,
      firstPlayedMs: t.firstPlayedMs,
      lastPlayedMs: t.lastPlayedMs,
      dormancyScore,
    };

    const repScore = t.acceptedCount * 2 + t.horizons.longWeight + (t.lastPlayedMs / 1e14);
    if (repScore > (canonicalBestScore.get(t.canonicalKey) ?? -1)) {
      canonicalBestScore.set(t.canonicalKey, repScore);
      canonicalToUri[t.canonicalKey] = t.uri;
    }
  }

  // Finalize Artist profiles (clusterId populated right after clustering)
  const artists: Record<string, IMusicArtistProfile> = {};
  for (const a of keptArtists) {
    const shortShare = sumShortArtist > 0 ? a.horizons.shortWeight / sumShortArtist : 0;
    const longShare = sumLongArtist > 0 ? a.horizons.longWeight / sumLongArtist : 0;
    const momentumRatio =
      longShare > 0.0005 || shortShare > 0.002
        ? clampNumber((shortShare + 0.003) / (longShare + 0.003), 0.25, 5.0)
        : 1.0;

    artists[a.key] = {
      key: a.key,
      name: a.name,
      horizons: roundHorizons(a.horizons),
      alpha: roundNum(a.alpha, 3),
      beta: roundNum(a.beta, 3),
      playCount: a.playCount,
      acceptedCount: a.acceptedCount,
      skipCount: a.skipCount,
      intentionalCount: a.intentionalCount,
      uniqueTracks: a.uniqueTracks.size,
      distinctDays: a.days.size,
      firstPlayedMs: a.firstPlayedMs,
      lastPlayedMs: a.lastPlayedMs,
      clusterId: 'c_misc',
      clusterWeights: [],
      hourlyProfile: smoothHourlyHistogram(a.hourlyCounts, 1.8, 2.5),
      weekendShare: roundNum(a.totalMass > 0 ? a.weekendMass / a.totalMass : globalWeekendShare, 4),
      momentumRatio: roundNum(momentumRatio, 3),
    };
  }

  // Build Co-Listening Graphs & First-Order Markov Transitions from accepted sessions
  const trackCoW = new Map<string, Map<string, number>>();
  const trackCoRaw = new Map<string, Map<string, number>>();
  const trackDeg = new Map<string, number>();
  let totalTrackPairMass = 0;

  const artistCoW = new Map<string, Map<string, number>>();
  const artistCoRaw = new Map<string, Map<string, number>>();
  const artistDeg = new Map<string, number>();
  let totalArtistPairMass = 0;

  const artistTransW = new Map<string, Map<string, number>>();
  const artistTransRaw = new Map<string, Map<string, number>>();

  const addPair = (
    wMap: Map<string, Map<string, number>>,
    rawMap: Map<string, Map<string, number>>,
    degMap: Map<string, number>,
    a: string,
    b: string,
    w: number,
  ): void => {
    let aMap = wMap.get(a);
    if (!aMap) {
      aMap = new Map();
      wMap.set(a, aMap);
    }
    aMap.set(b, (aMap.get(b) ?? 0) + w);

    let aRaw = rawMap.get(a);
    if (!aRaw) {
      aRaw = new Map();
      rawMap.set(a, aRaw);
    }
    aRaw.set(b, (aRaw.get(b) ?? 0) + 1);
    degMap.set(a, (degMap.get(a) ?? 0) + w);
  };

  const WINDOW = 5;

  for (const session of sessions) {
    const n = session.length;
    if (n < 2) continue;

    for (let i = 0; i < n; i += 1) {
      const pi = session[i]!;
      const maxJ = Math.min(n - 1, i + WINDOW);

      // Consecutive transition (i -> i+1)
      if (i + 1 < n) {
        const next = session[i + 1]!;
        if (next.primaryArtistKey !== pi.primaryArtistKey) {
          const tw = 0.5 * (pi.recencyWeight + next.recencyWeight);
          let tRow = artistTransW.get(pi.primaryArtistKey);
          if (!tRow) {
            tRow = new Map();
            artistTransW.set(pi.primaryArtistKey, tRow);
          }
          tRow.set(next.primaryArtistKey, (tRow.get(next.primaryArtistKey) ?? 0) + tw);

          let rRow = artistTransRaw.get(pi.primaryArtistKey);
          if (!rRow) {
            rRow = new Map();
            artistTransRaw.set(pi.primaryArtistKey, rRow);
          }
          rRow.set(next.primaryArtistKey, (rRow.get(next.primaryArtistKey) ?? 0) + 1);
        }
      }

      for (let j = i + 1; j <= maxJ; j += 1) {
        const pj = session[j]!;
        const dist = j - i;
        const pairWeight = (1 / (1 + 0.35 * (dist - 1))) * Math.sqrt(pi.recencyWeight * pj.recencyWeight);

        if (pi.uri !== pj.uri && allowedTrackUris.has(pi.uri) && allowedTrackUris.has(pj.uri)) {
          addPair(trackCoW, trackCoRaw, trackDeg, pi.uri, pj.uri, pairWeight);
          addPair(trackCoW, trackCoRaw, trackDeg, pj.uri, pi.uri, pairWeight);
          totalTrackPairMass += 2 * pairWeight;
        }

        if (
          pi.primaryArtistKey !== pj.primaryArtistKey &&
          allowedArtistKeys.has(pi.primaryArtistKey) &&
          allowedArtistKeys.has(pj.primaryArtistKey)
        ) {
          addPair(artistCoW, artistCoRaw, artistDeg, pi.primaryArtistKey, pj.primaryArtistKey, pairWeight);
          addPair(artistCoW, artistCoRaw, artistDeg, pj.primaryArtistKey, pi.primaryArtistKey, pairWeight);
          totalArtistPairMass += 2 * pairWeight;
        }
      }
    }
  }

  const trackGraph = buildSparseCoGraph(
    trackCoW,
    trackCoRaw,
    trackDeg,
    totalTrackPairMass,
    maxTrackNeighbors,
    3.5,
    allowedTrackUris,
  );

  const artistGraph = buildSparseCoGraph(
    artistCoW,
    artistCoRaw,
    artistDeg,
    totalArtistPairMass,
    maxArtistNeighbors,
    4.0,
    allowedArtistKeys,
  );

  const artistTransitions = buildMarkovTransitions(
    artistTransW,
    artistTransRaw,
    12,
    2.5,
    allowedArtistKeys,
  );

  // Discover latent taste clusters & assign back to artists
  const { clusters, artistClusterMap } = discoverTasteClusters(artists, artistGraph, globalWeekendShare);
  for (const [artistKey, assignment] of artistClusterMap) {
    const artist = artists[artistKey];
    if (artist) {
      artist.clusterId = assignment.primary;
      artist.clusterWeights = assignment.soft;
    }
  }

  // Build Cluster-to-Cluster Markov transitions
  const clusterTransW = new Map<string, Map<string, number>>();
  const clusterTransRaw = new Map<string, Map<string, number>>();
  for (const session of sessions) {
    for (let i = 0; i < session.length - 1; i += 1) {
      const c1 = artists[session[i]!.primaryArtistKey]?.clusterId;
      const c2 = artists[session[i + 1]!.primaryArtistKey]?.clusterId;
      if (!c1 || !c2 || c1 === 'c_misc' || c2 === 'c_misc') continue;
      const w = 0.5 * (session[i]!.recencyWeight + session[i + 1]!.recencyWeight);
      let row = clusterTransW.get(c1);
      if (!row) {
        row = new Map();
        clusterTransW.set(c1, row);
      }
      row.set(c2, (row.get(c2) ?? 0) + w);

      let rRow = clusterTransRaw.get(c1);
      if (!rRow) {
        rRow = new Map();
        clusterTransRaw.set(c1, rRow);
      }
      rRow.set(c2, (rRow.get(c2) ?? 0) + 1);
    }
  }
  const clusterTransitions = buildMarkovTransitions(clusterTransW, clusterTransRaw, 10, 3.0);

  // Forgotten Favorites pre-sorted index
  const forgottenFavoriteUris = Object.values(tracks)
    .filter((t) => t.dormancyScore >= 0.22)
    .sort((a, b) => b.dormancyScore - a.dormancyScore || b.acceptedCount - a.acceptedCount)
    .slice(0, 400)
    .map((t) => t.uri);

  return {
    totalInteractions: interactions.length,
    acceptedInteractions,
    uniqueTracks: trackMap.size,
    uniqueArtists: artistMap.size,
    globalHourlyProfile,
    globalWeekendShare,
    tracks,
    canonicalToUri,
    recordingIdentity: makeRecordingIndex(tracks, identity.aliasToUri, identity.isrcToUri, identity.blocked),
    artists,
    clusters,
    trackGraph,
    artistGraph,
    artistTransitions,
    clusterTransitions,
    forgottenFavoriteUris,
  };
}
