// Strict zero-leakage temporal holdout benchmark harness for Music and Podcasts.
// Enforces:
//   - Strict as-of-time candidate catalogs (zero future show/episode metadata leakage)
//   - Deterministic Fisher-Yates candidate shuffling before every ranker
//   - Equal candidate metadata across target and distractors in show-level podcast ranking
//   - Separate show-level prediction vs as-of-time exact-episode resume ranking
//   - Full temporal coverage (no silent truncation dropping December Observer queries)
//   - Explicit reporting of date ranges, source splits (archive vs observer),
//     eligible vs evaluated counts, and missing/filtered candidates per ranker
//   - Pluggable real baseline rankers (so real V1/V2 from experiments/session-analytics can be injected)

import { performance } from 'node:perf_hooks';
import { scoreMusicInteraction } from './music-builder.js';
import { rankMusicCandidates } from './music-ranker.js';
import {
  buildCanonicalTrackKey,
  normalizeShowKey,
  roundNum,
  splitArtistCredits,
} from './normalize.js';
import { rankPodcastCandidates } from './podcast-ranker.js';
import {
  buildEngineProfileV3,
  roundTripCompactProfileV3,
  type IProfileSizeReport,
} from './profile-io.js';
import type {
  IEngineProfileV3,
  IMusicCandidate,
  IMusicInteraction,
  IMusicSessionEvent,
  IPodcastCandidate,
  IPodcastInteraction,
  TPodcastRankingStrategy,
} from './types.js';

export type TEvalSourceBucket = 'archive' | 'observer' | 'mixed';

export interface IDateRangeSummary {
  minIso: string | null;
  maxIso: string | null;
}

export interface ISourceBreakdownCounts {
  archive: number;
  observer: number;
  mixed?: number;
}

export interface IMusicModelMetrics {
  model: string;
  pairwiseSessionAgreement: number;
  pairwiseEvaluatedPairs: number;
  ndcgAt10: number;
  hitRateAt5: number;
  hitRateAt10: number;
  mrr: number;
  avgUniqueArtistsAt10: number;
  avgIntraListDiversity: number;
  avgQueryLatencyMs: number;
  evaluatedSessions: number;
  totalPoolCandidates: number;
  missingCandidates: number;
  missingCandidateRate: number;
  filteredOutPositives: number;
}

export interface IPodcastModelMetrics {
  model: string;
  showHitRateAt3: number;
  showHitRateAt5: number;
  ndcgAt5: number;
  mrr: number;
  avgQueryLatencyMs: number;
  evaluatedQueries: number;
  totalPoolCandidates: number;
  missingCandidates: number;
  missingCandidateRate: number;
  filteredOutTargets: number;
}

export interface IEpisodeResumeMetrics {
  model: string;
  episodeHitRateAt1: number;
  episodeHitRateAt3: number;
  episodeHitRateAt5: number;
  ndcgAt5: number;
  mrr: number;
  avgQueryLatencyMs: number;
  evaluatedQueries: number;
  totalPoolCandidates: number;
  missingCandidates: number;
  filteredOutTargets: number;
}

export interface IExternalMusicRanker {
  name: string;
  rank: (input: {
    candidates: IMusicCandidate[];
    contextPlays: IMusicSessionEvent[];
    nowMs: number;
    timeZone: string;
  }) => Array<{ uri: string; canonicalKey: string; artistKey: string; score: number }>;
}

export interface IExternalPodcastRanker {
  name: string;
  rankShowLevel: (input: {
    candidates: IPodcastCandidate[];
    recentShowNames: string[];
    nowMs: number;
    timeZone: string;
  }) => Array<{ uri: string; showKey: string; score: number }>;
  rankEpisodeResume?: (input: {
    candidates: IPodcastCandidate[];
    recentShowNames: string[];
    nowMs: number;
    timeZone: string;
  }) => Array<{ uri: string; showKey: string; score: number }>;
}

export interface ICompactParityTolerances {
  maxSharedScoreDiff: number;
  minAvgTopKOverlap: number;
  minTop1AgreementRate: number;
}

export interface ICompactParityDomainReport {
  queriesEvaluated: number;
  topK: number;
  exactTopKOrderMatches: number;
  exactTopKOrderRate: number;
  top1AgreementCount: number;
  top1AgreementRate: number;
  avgTopKOverlap: number;
  maxSharedScoreDiff: number;
  meanSharedScoreDiff: number;
  rankingChangesCount: number;
  tolerances: ICompactParityTolerances;
  withinTolerance: boolean;
}

export interface ICompactParityAuditReport {
  note: string;
  seed: number;
  queryCount: number;
  topK: number;
  compactProfileSize: IProfileSizeReport;
  music: ICompactParityDomainReport;
  podcastDefault90d: ICompactParityDomainReport;
  podcastV3Adaptive: ICompactParityDomainReport;
  allWithinTolerance: boolean;
}

export interface ICompactParityAuditOptions {
  queryCount?: number;
  musicPoolSize?: number;
  podcastPoolSize?: number;
  topK?: number;
  seed?: number;
  tolerances?: Partial<ICompactParityTolerances>;
}

export interface ITemporalEvaluationReport {
  windowName: string;
  methodologyNote: string;
  splitIso: string;
  evalWindowStartIso: string;
  evalWindowEndIso: string | null;
  timeZone: string;
  trainDateRange: IDateRangeSummary;
  testDateRange: IDateRangeSummary;
  trainCounts: {
    music: number;
    podcast: number;
    musicBySource: ISourceBreakdownCounts;
    podcastBySource: ISourceBreakdownCounts;
  };
  testCounts: {
    music: number;
    podcast: number;
    musicBySource: ISourceBreakdownCounts;
    podcastBySource: ISourceBreakdownCounts;
  };
  coverage: {
    music: {
      eligibleSessions: number;
      evaluatedSessions: number;
      evaluatedDateRange: IDateRangeSummary;
      evaluatedBySource: ISourceBreakdownCounts;
      eligibleBySource: ISourceBreakdownCounts;
    };
    podcastShowLevel: {
      taskType: 'offline_sampled_show_ranking';
      eligibleEvents: number;
      evaluatedEvents: number;
      coldStartUnseenShowEvents: number;
      evaluatedDateRange: IDateRangeSummary;
      evaluatedBySource: ISourceBreakdownCounts;
    };
    podcastEpisodeResume: {
      taskType: 'offline_asof_episode_resume_ranking';
      simulatedAsOfResumePoint: true;
      eligibleResumedEvents: number;
      evaluatedResumedEvents: number;
      futureUnseenEpisodeEvents: number;
      evaluatedDateRange: IDateRangeSummary;
      evaluatedBySource: ISourceBreakdownCounts;
    };
  };
  profileBuildMs: number;
  compactProfileSize: IProfileSizeReport;
  music: IMusicModelMetrics[];
  musicBySource: {
    archive: IMusicModelMetrics[];
    observer: IMusicModelMetrics[];
  };
  podcastShowLevel: IPodcastModelMetrics[];
  podcastShowLevelBySource: {
    archive: IPodcastModelMetrics[];
    observer: IPodcastModelMetrics[];
  };
  podcastEpisodeResume: IEpisodeResumeMetrics[];
}

export interface ITemporalEvalOptions {
  windowName?: string;
  /** Train cutoff timestamp in ms (all training events must have timestampMs <= splitTimestampMs). */
  splitTimestampMs?: number;
  /** Optional start of evaluation window (defaults to splitTimestampMs). */
  evalWindowStartMs?: number;
  /** Optional inclusive end of evaluation window (defaults to unbounded). */
  evalWindowEndMs?: number;
  timeZone?: string;
  /** Optional cap on evaluated music sessions (defaults to Infinity — evaluate ALL eligible). */
  maxMusicEvalSessions?: number;
  /** Optional cap on evaluated podcast events (defaults to Infinity — evaluate ALL eligible). */
  maxPodcastEvalSessions?: number;
  candidatePoolSize?: number;
  podcastPoolSize?: number;
  seed?: number;
  /** Optional external rankers (e.g. REAL V1 & V2 implementations) built on the exact train split. */
  buildExternalMusicRankers?: (
    trainMusic: IMusicInteraction[],
    splitMs: number,
    profile: IEngineProfileV3,
  ) => IExternalMusicRanker[];
  buildExternalPodcastRankers?: (
    trainPodcast: IPodcastInteraction[],
    splitMs: number,
    profile: IEngineProfileV3,
  ) => IExternalPodcastRanker[];
}

// ---- Deterministic PRNG & Fisher-Yates Shuffle -----------------------------

function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function deterministicShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function dateRangeOf(timestamps: number[]): IDateRangeSummary {
  if (timestamps.length === 0) return { minIso: null, maxIso: null };
  let min = timestamps[0]!;
  let max = timestamps[0]!;
  for (const t of timestamps) {
    if (t < min) min = t;
    if (t > max) max = t;
  }
  return {
    minIso: new Date(min).toISOString(),
    maxIso: new Date(max).toISOString(),
  };
}

function median(values: number[], fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

// ---- IR & Diversity Metrics ------------------------------------------------

function ndcgAtK(rankedKeys: string[], positives: Set<string>, k: number): number {
  let dcg = 0;
  for (let i = 0; i < Math.min(k, rankedKeys.length); i += 1) {
    if (positives.has(rankedKeys[i]!)) {
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const idealCount = Math.min(k, positives.size);
  let idcg = 0;
  for (let i = 0; i < idealCount; i += 1) {
    idcg += 1 / Math.log2(i + 2);
  }
  return idcg > 0 ? dcg / idcg : 0;
}

function mrrScore(rankedKeys: string[], positives: Set<string>): number {
  for (let i = 0; i < rankedKeys.length; i += 1) {
    if (positives.has(rankedKeys[i]!)) {
      return 1 / (i + 1);
    }
  }
  return 0;
}

function hitAtK(rankedKeys: string[], positives: Set<string>, k: number): number {
  for (let i = 0; i < Math.min(k, rankedKeys.length); i += 1) {
    if (positives.has(rankedKeys[i]!)) return 1;
  }
  return 0;
}

function intraListDiversity(artists: string[]): number {
  const n = artists.length;
  if (n < 2) return 0;
  let diffPairs = 0;
  let totalPairs = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      totalPairs += 1;
      if (artists[i] !== artists[j]) diffPairs += 1;
    }
  }
  return totalPairs > 0 ? diffPairs / totalPairs : 0;
}

interface IMusicAcc {
  pairwiseWins: number;
  pairwiseTotal: number;
  ndcgSum: number;
  hit5Sum: number;
  hit10Sum: number;
  mrrSum: number;
  uniqueArtistsSum: number;
  ildSum: number;
  latencyMsSum: number;
  sessions: number;
  totalPoolCandidates: number;
  missingCandidates: number;
  filteredOutPositives: number;
}

function createMusicAcc(): IMusicAcc {
  return {
    pairwiseWins: 0,
    pairwiseTotal: 0,
    ndcgSum: 0,
    hit5Sum: 0,
    hit10Sum: 0,
    mrrSum: 0,
    uniqueArtistsSum: 0,
    ildSum: 0,
    latencyMsSum: 0,
    sessions: 0,
    totalPoolCandidates: 0,
    missingCandidates: 0,
    filteredOutPositives: 0,
  };
}

function finalizeMusicAcc(model: string, a: IMusicAcc): IMusicModelMetrics {
  const n = a.sessions;
  return {
    model,
    pairwiseSessionAgreement: roundNum(a.pairwiseTotal > 0 ? a.pairwiseWins / a.pairwiseTotal : 0, 4),
    pairwiseEvaluatedPairs: a.pairwiseTotal,
    ndcgAt10: roundNum(n > 0 ? a.ndcgSum / n : 0, 4),
    hitRateAt5: roundNum(n > 0 ? a.hit5Sum / n : 0, 4),
    hitRateAt10: roundNum(n > 0 ? a.hit10Sum / n : 0, 4),
    mrr: roundNum(n > 0 ? a.mrrSum / n : 0, 4),
    avgUniqueArtistsAt10: roundNum(n > 0 ? a.uniqueArtistsSum / n : 0, 2),
    avgIntraListDiversity: roundNum(n > 0 ? a.ildSum / n : 0, 4),
    avgQueryLatencyMs: roundNum(n > 0 ? a.latencyMsSum / n : 0, 3),
    evaluatedSessions: n,
    totalPoolCandidates: a.totalPoolCandidates,
    missingCandidates: a.missingCandidates,
    missingCandidateRate: roundNum(a.totalPoolCandidates > 0 ? a.missingCandidates / a.totalPoolCandidates : 0, 4),
    filteredOutPositives: a.filteredOutPositives,
  };
}

interface IPodAcc {
  hit3Sum: number;
  hit5Sum: number;
  ndcg5Sum: number;
  mrrSum: number;
  latencyMsSum: number;
  queries: number;
  totalPoolCandidates: number;
  missingCandidates: number;
  filteredOutTargets: number;
}

function createPodAcc(): IPodAcc {
  return {
    hit3Sum: 0,
    hit5Sum: 0,
    ndcg5Sum: 0,
    mrrSum: 0,
    latencyMsSum: 0,
    queries: 0,
    totalPoolCandidates: 0,
    missingCandidates: 0,
    filteredOutTargets: 0,
  };
}

function finalizePodAcc(model: string, a: IPodAcc): IPodcastModelMetrics {
  const n = a.queries;
  return {
    model,
    showHitRateAt3: roundNum(n > 0 ? a.hit3Sum / n : 0, 4),
    showHitRateAt5: roundNum(n > 0 ? a.hit5Sum / n : 0, 4),
    ndcgAt5: roundNum(n > 0 ? a.ndcg5Sum / n : 0, 4),
    mrr: roundNum(n > 0 ? a.mrrSum / n : 0, 4),
    avgQueryLatencyMs: roundNum(n > 0 ? a.latencyMsSum / n : 0, 3),
    evaluatedQueries: n,
    totalPoolCandidates: a.totalPoolCandidates,
    missingCandidates: a.missingCandidates,
    missingCandidateRate: roundNum(a.totalPoolCandidates > 0 ? a.missingCandidates / a.totalPoolCandidates : 0, 4),
    filteredOutTargets: a.filteredOutTargets,
  };
}

interface IEpResumeAcc {
  hit1Sum: number;
  hit3Sum: number;
  hit5Sum: number;
  ndcg5Sum: number;
  mrrSum: number;
  latencyMsSum: number;
  queries: number;
  totalPoolCandidates: number;
  missingCandidates: number;
  filteredOutTargets: number;
}

function createEpResumeAcc(): IEpResumeAcc {
  return {
    hit1Sum: 0,
    hit3Sum: 0,
    hit5Sum: 0,
    ndcg5Sum: 0,
    mrrSum: 0,
    latencyMsSum: 0,
    queries: 0,
    totalPoolCandidates: 0,
    missingCandidates: 0,
    filteredOutTargets: 0,
  };
}

function finalizeEpResumeAcc(model: string, a: IEpResumeAcc): IEpisodeResumeMetrics {
  const n = a.queries;
  return {
    model,
    episodeHitRateAt1: roundNum(n > 0 ? a.hit1Sum / n : 0, 4),
    episodeHitRateAt3: roundNum(n > 0 ? a.hit3Sum / n : 0, 4),
    episodeHitRateAt5: roundNum(n > 0 ? a.hit5Sum / n : 0, 4),
    ndcgAt5: roundNum(n > 0 ? a.ndcg5Sum / n : 0, 4),
    mrr: roundNum(n > 0 ? a.mrrSum / n : 0, 4),
    avgQueryLatencyMs: roundNum(n > 0 ? a.latencyMsSum / n : 0, 3),
    evaluatedQueries: n,
    totalPoolCandidates: a.totalPoolCandidates,
    missingCandidates: a.missingCandidates,
    filteredOutTargets: a.filteredOutTargets,
  };
}

function classifySessionSource(events: IMusicInteraction[]): TEvalSourceBucket {
  let hasArchive = false;
  let hasObserver = false;
  for (const e of events) {
    if (e.source === 'observer') hasObserver = true;
    else hasArchive = true;
  }
  if (hasArchive && hasObserver) return 'mixed';
  return hasObserver ? 'observer' : 'archive';
}

/**
 * Runs a strict, zero-leakage temporal holdout benchmark.
 * Never leaks future show/episode metadata, shuffles candidates deterministically before
 * every ranker, reports missing/filtered candidates explicitly, and separates archive vs observer
 * and show-level vs as-of-time exact-episode resume evaluations.
 */
export function runTemporalEvaluation(
  allMusic: IMusicInteraction[],
  allPodcast: IPodcastInteraction[],
  options: ITemporalEvalOptions = {},
): ITemporalEvaluationReport {
  const windowName = options.windowName ?? 'temporal-holdout';
  const timeZone = options.timeZone ?? 'UTC';
  const maxMusicEvalSessions = options.maxMusicEvalSessions ?? Infinity;
  const maxPodcastEvalSessions = options.maxPodcastEvalSessions ?? Infinity;
  const candidatePoolSize = options.candidatePoolSize ?? 60;
  const podcastPoolSize = options.podcastPoolSize ?? 30;

  const sortedMusic = [...allMusic].sort((a, b) => a.timestampMs - b.timestampMs);
  const sortedPodcast = [...allPodcast].sort((a, b) => a.timestampMs - b.timestampMs);

  const latestMs = Math.max(
    sortedMusic[sortedMusic.length - 1]?.timestampMs ?? 0,
    sortedPodcast[sortedPodcast.length - 1]?.timestampMs ?? 0,
  );
  const splitMs = options.splitTimestampMs ?? (latestMs - 75 * 86_400_000);
  const evalStartMs = options.evalWindowStartMs ?? splitMs;
  const evalEndMs = options.evalWindowEndMs ?? Infinity;

  const trainMusic = sortedMusic.filter((m) => m.timestampMs <= splitMs);
  const testMusic = sortedMusic.filter((m) => m.timestampMs > evalStartMs && m.timestampMs <= evalEndMs);
  const trainPodcast = sortedPodcast.filter((p) => p.timestampMs <= splitMs);
  const testPodcast = sortedPodcast.filter((p) => p.timestampMs > evalStartMs && p.timestampMs <= evalEndMs);

  const t0 = performance.now();
  const verboseProfile = buildEngineProfileV3(trainMusic, trainPodcast, {
    asOfMs: splitMs,
    timeZone,
  });
  // Production hosted engine uses the packed -> unpacked compact profile, so evaluate it by default
  const { profile: compactProfile, size: compactProfileSize } =
    roundTripCompactProfileV3(verboseProfile);
  const profileBuildMs = roundNum(performance.now() - t0, 1);

  // Simple baseline statistics computed strictly from train split (no V3 scoring reuse)
  const trainTrackPlayCounts = new Map<string, number>();
  const trainCanonicalPlayCounts = new Map<string, number>();
  for (const m of trainMusic) {
    if (m.msPlayed >= 30_000) {
      trainTrackPlayCounts.set(m.uri, (trainTrackPlayCounts.get(m.uri) ?? 0) + 1);
      const ck = buildCanonicalTrackKey(m.title, m.artist);
      trainCanonicalPlayCounts.set(ck, (trainCanonicalPlayCounts.get(ck) ?? 0) + 1);
    }
  }

  // Strictly as-of-time podcast show statistics (NO future test shows or episodes!)
  const trainShowHours = new Map<string, number>();
  const trainShowRecentHours = new Map<string, number>();
  const trainShowLastPlayedMs = new Map<string, number>();
  const trainShowNames = new Map<string, string>();
  const trainShowDurations = new Map<string, number[]>();

  // Track episodes started BEFORE splitMs for as-of-time exact episode resume evaluation
  interface IAsOfEpisode {
    uri: string;
    title: string;
    showKey: string;
    showName: string;
    totalListenedMs: number;
    durationMs?: number;
    lastPlayedMs: number;
    anyTrackDone: boolean;
  }
  const trainEpisodesByUri = new Map<string, IAsOfEpisode>();

  for (const p of trainPodcast) {
    const sk = normalizeShowKey(p.showName);
    if (!sk) continue;
    if (!trainShowNames.has(sk)) trainShowNames.set(sk, p.showName);
    const hours = Math.max(0, p.msPlayed) / 3_600_000;
    trainShowHours.set(sk, (trainShowHours.get(sk) ?? 0) + hours);
    const decay = Math.pow(0.5, Math.max(0, splitMs - p.timestampMs) / (90 * 86_400_000));
    trainShowRecentHours.set(sk, (trainShowRecentHours.get(sk) ?? 0) + hours * decay);
    trainShowLastPlayedMs.set(sk, Math.max(trainShowLastPlayedMs.get(sk) ?? 0, p.timestampMs));
    if (p.durationMs && p.durationMs >= 120_000) {
      let arr = trainShowDurations.get(sk);
      if (!arr) {
        arr = [];
        trainShowDurations.set(sk, arr);
      }
      arr.push(p.durationMs / 60_000);
    }

    if (p.uri && p.msPlayed >= 5_000) {
      let ep = trainEpisodesByUri.get(p.uri);
      if (!ep) {
        ep = {
          uri: p.uri,
          title: p.episodeTitle,
          showKey: sk,
          showName: p.showName,
          totalListenedMs: 0,
          durationMs: p.durationMs,
          lastPlayedMs: p.timestampMs,
          anyTrackDone: false,
        };
        trainEpisodesByUri.set(p.uri, ep);
      }
      ep.totalListenedMs += Math.max(0, p.msPlayed);
      ep.lastPlayedMs = Math.max(ep.lastPlayedMs, p.timestampMs);
      if (!ep.durationMs && p.durationMs) ep.durationMs = p.durationMs;
      if ((p.reasonEnd ?? '').toLowerCase() === 'trackdone') ep.anyTrackDone = true;
    }
  }

  const trainShowTypicalMin = new Map<string, number>();
  for (const [sk, durs] of trainShowDurations) {
    trainShowTypicalMin.set(sk, Math.round(median(durs, 35)));
  }

  // Assemble music rankers: Popularity baseline + injected real baselines (V1, V2) + V3 Compact (Production) + V3 Verbose (Reference)
  const externalMusicRankers = options.buildExternalMusicRankers
    ? options.buildExternalMusicRankers(trainMusic, splitMs, compactProfile)
    : [];

  const makeV3MusicRanker = (
    name: string,
    targetProfile: IEngineProfileV3,
  ): IExternalMusicRanker => ({
    name,
    rank: ({ candidates, contextPlays, nowMs, timeZone: tz }) => {
      const res = rankMusicCandidates(targetProfile, {
        candidates,
        mode: 'adaptive',
        limit: candidates.length,
        nowMs,
        timeZone: tz,
        recentPlays: contextPlays,
        maxPerArtist: candidates.length,
      });
      return res.recommendations.map((r) => ({
        uri: r.candidate.uri,
        canonicalKey: r.canonicalKey,
        artistKey: splitArtistCredits(r.candidate.artist, r.candidate.artists)[0] ?? '',
        score: r.score,
      }));
    },
  });

  const allMusicRankers: IExternalMusicRanker[] = [
    {
      name: 'Popularity (Train Plays >=30s)',
      rank: ({ candidates }) =>
        candidates
          .map((c) => {
            const canonicalKey = buildCanonicalTrackKey(c.title, c.artist);
            const artistKey = splitArtistCredits(c.artist, c.artists)[0] ?? '';
            const count = trainTrackPlayCounts.get(c.uri) ?? trainCanonicalPlayCounts.get(canonicalKey) ?? 0;
            return { uri: c.uri, canonicalKey, artistKey, score: Math.log1p(count) };
          })
          .sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri)),
    },
    ...externalMusicRankers,
    makeV3MusicRanker('V3 (Compact Production)', compactProfile),
    makeV3MusicRanker('V3 (Verbose Reference)', verboseProfile),
  ];

  // ---- Music Temporal Evaluation (offline sampled candidate ranking) ----
  // Build as-of-time train catalog keyed by canonical track key to avoid duplicate releases
  const catalogByCanonical = new Map<string, IMusicCandidate>();
  for (const m of trainMusic) {
    const ck = buildCanonicalTrackKey(m.title, m.artist);
    if (!catalogByCanonical.has(ck)) {
      catalogByCanonical.set(ck, {
        uri: m.uri,
        title: m.title,
        artist: m.artist,
        ...(m.album ? { album: m.album } : {}),
        ...(m.durationMs ? { durationMs: m.durationMs } : {}),
      });
    }
  }
  const trainCatalog = [...catalogByCanonical.values()];

  // Sessionize test music (30-min inactivity gap)
  const testMusicSessions: IMusicInteraction[][] = [];
  let curSess: IMusicInteraction[] = [];
  for (const m of testMusic) {
    if (curSess.length > 0 && m.timestampMs - curSess[curSess.length - 1]!.timestampMs > 30 * 60_000) {
      testMusicSessions.push(curSess);
      curSess = [];
    }
    curSess.push(m);
  }
  if (curSess.length > 0) testMusicSessions.push(curSess);

  // Eligible sessions: at least 3 accepted plays (first 2 form live prefix, remaining are targets)
  const eligibleMusicSessions = testMusicSessions.filter(
    (s) => s.filter((e) => scoreMusicInteraction(e).accepted).length >= 3,
  );
  const eligibleMusicBySource: ISourceBreakdownCounts = { archive: 0, observer: 0, mixed: 0 };
  for (const s of eligibleMusicSessions) {
    const b = classifySessionSource(s);
    eligibleMusicBySource[b] = (eligibleMusicBySource[b] ?? 0) + 1;
  }

  const evalMusicSessions = Number.isFinite(maxMusicEvalSessions)
    ? eligibleMusicSessions.slice(0, maxMusicEvalSessions)
    : eligibleMusicSessions;

  const rng = createRng(options.seed ?? 20261226);

  const musicOverall = new Map<string, IMusicAcc>();
  const musicArchive = new Map<string, IMusicAcc>();
  const musicObserver = new Map<string, IMusicAcc>();
  for (const r of allMusicRankers) {
    musicOverall.set(r.name, createMusicAcc());
    musicArchive.set(r.name, createMusicAcc());
    musicObserver.set(r.name, createMusicAcc());
  }

  const evaluatedMusicTimestamps: number[] = [];
  const evaluatedMusicBySource: ISourceBreakdownCounts = { archive: 0, observer: 0, mixed: 0 };

  for (const session of evalMusicSessions) {
    const scoredEvents = session.map((ev) => ({ ev, sc: scoreMusicInteraction(ev) }));
    const acceptedEvents = scoredEvents.filter((x) => x.sc.accepted);
    const skippedEvents = scoredEvents.filter((x) => x.sc.skipped);
    if (acceptedEvents.length < 3) continue;

    const prefixCutoffTs = acceptedEvents[1]!.ev.timestampMs;
    const contextPlays: IMusicSessionEvent[] = scoredEvents
      .filter((x) => x.ev.timestampMs <= prefixCutoffTs)
      .map((x) => ({
        uri: x.ev.uri,
        title: x.ev.title,
        artist: x.ev.artist,
        playedAtMs: x.ev.timestampMs,
        signal: x.sc.signal,
      }));

    const futureAccepted = acceptedEvents.filter((x) => x.ev.timestampMs > prefixCutoffTs);
    const futureSkipped = skippedEvents.filter((x) => x.ev.timestampMs > prefixCutoffTs);
    if (futureAccepted.length === 0) continue;

    // Build canonical-deduplicated candidate pool so every ranker sees identical candidates
    const poolByCanonical = new Map<string, IMusicCandidate>();
    const positiveCanonicals = new Set<string>();
    const skippedCanonicals = new Set<string>();

    for (const x of futureAccepted) {
      const ck = buildCanonicalTrackKey(x.ev.title, x.ev.artist);
      positiveCanonicals.add(ck);
      if (!poolByCanonical.has(ck)) {
        poolByCanonical.set(ck, {
          uri: x.ev.uri,
          title: x.ev.title,
          artist: x.ev.artist,
          ...(x.ev.album ? { album: x.ev.album } : {}),
        });
      }
    }
    for (const x of futureSkipped) {
      const ck = buildCanonicalTrackKey(x.ev.title, x.ev.artist);
      if (positiveCanonicals.has(ck)) continue;
      skippedCanonicals.add(ck);
      if (!poolByCanonical.has(ck)) {
        poolByCanonical.set(ck, {
          uri: x.ev.uri,
          title: x.ev.title,
          artist: x.ev.artist,
          ...(x.ev.album ? { album: x.ev.album } : {}),
        });
      }
    }

    let guard = 0;
    while (poolByCanonical.size < candidatePoolSize && trainCatalog.length > 0 && guard < candidatePoolSize * 5) {
      guard += 1;
      const pick = trainCatalog[Math.floor(rng() * trainCatalog.length)]!;
      const ck = buildCanonicalTrackKey(pick.title, pick.artist);
      if (poolByCanonical.has(ck)) continue;
      poolByCanonical.set(ck, pick);
    }

    // Shuffle deterministically BEFORE giving to any ranker
    const candidates = deterministicShuffle([...poolByCanonical.values()], rng);
    const expectedCanonicalCount = poolByCanonical.size;
    const queryNowMs = prefixCutoffTs + 180_000;
    const sourceBucket = classifySessionSource(session);

    evaluatedMusicTimestamps.push(prefixCutoffTs);
    evaluatedMusicBySource[sourceBucket] = (evaluatedMusicBySource[sourceBucket] ?? 0) + 1;

    for (const ranker of allMusicRankers) {
      const start = performance.now();
      const ranked = ranker.rank({
        candidates,
        contextPlays,
        nowMs: queryNowMs,
        timeZone,
      });
      const elapsed = performance.now() - start;

      const returnedCanonicals = new Set(ranked.map((r) => r.canonicalKey));
      const missingCount = Math.max(0, expectedCanonicalCount - returnedCanonicals.size);
      let filteredPositives = 0;
      for (const pos of positiveCanonicals) {
        if (!returnedCanonicals.has(pos)) filteredPositives += 1;
      }

      const keys = ranked.map((r) => r.canonicalKey);
      const top10Artists = ranked.slice(0, 10).map((r) => r.artistKey);
      const ndcg = ndcgAtK(keys, positiveCanonicals, 10);
      const h5 = hitAtK(keys, positiveCanonicals, 5);
      const h10 = hitAtK(keys, positiveCanonicals, 10);
      const mrr = mrrScore(keys, positiveCanonicals);
      const uniqArtists = new Set(top10Artists).size;
      const ild = intraListDiversity(top10Artists);

      // Pairwise session agreement (penalize filtered positives by assigning -Infinity)
      let pwWins = 0;
      let pwTotal = 0;
      if (skippedCanonicals.size > 0) {
        const scoreByCanonical = new Map<string, number>();
        for (const r of ranked) {
          if (!scoreByCanonical.has(r.canonicalKey)) {
            scoreByCanonical.set(r.canonicalKey, r.score);
          }
        }
        for (const pos of positiveCanonicals) {
          const ps = scoreByCanonical.get(pos) ?? -Infinity;
          for (const neg of skippedCanonicals) {
            const ns = scoreByCanonical.get(neg) ?? -Infinity;
            pwTotal += 1;
            if (ps > ns + 1e-9) pwWins += 1;
            else if (Math.abs(ps - ns) <= 1e-9 || (ps === -Infinity && ns === -Infinity)) pwWins += 0.5;
          }
        }
      }

      const targets = [musicOverall.get(ranker.name)!];
      if (sourceBucket === 'archive') targets.push(musicArchive.get(ranker.name)!);
      else if (sourceBucket === 'observer') targets.push(musicObserver.get(ranker.name)!);

      for (const acc of targets) {
        acc.latencyMsSum += elapsed;
        acc.sessions += 1;
        acc.ndcgSum += ndcg;
        acc.hit5Sum += h5;
        acc.hit10Sum += h10;
        acc.mrrSum += mrr;
        acc.uniqueArtistsSum += uniqArtists;
        acc.ildSum += ild;
        acc.pairwiseWins += pwWins;
        acc.pairwiseTotal += pwTotal;
        acc.totalPoolCandidates += expectedCanonicalCount;
        acc.missingCandidates += missingCount;
        acc.filteredOutPositives += filteredPositives;
      }
    }
  }

  // ---- Podcast Task A: Unbiased Show-Level Next-Show Sampled Ranking --------
  // Strictly as-of-time show catalog: ONLY shows seen in trainPodcast (<= splitMs)!
  const knownTrainShows = [...trainShowNames.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const topTrainShowKeys = [...trainShowHours.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.min(18, podcastPoolSize - 1))
    .map(([sk]) => sk);

  const externalPodRankers = options.buildExternalPodcastRankers
    ? options.buildExternalPodcastRankers(trainPodcast, splitMs, compactProfile)
    : [];

  const makePodcastShowRanker = (
    name: string,
    targetProfile: IEngineProfileV3,
    rankingStrategy: TPodcastRankingStrategy,
  ): IExternalPodcastRanker => ({
    name,
    rankShowLevel: ({ candidates, recentShowNames, nowMs, timeZone: tz }) => {
      const res = rankPodcastCandidates(targetProfile, {
        candidates,
        mode: 'auto',
        rankingStrategy,
        limit: candidates.length,
        nowMs,
        timeZone: tz,
        recentShowNames,
        excludeCompleted: false,
        maxPerShow: 1,
      });
      return res.recommendations.map((r) => ({
        uri: r.candidate.uri,
        showKey: r.showKey,
        score: r.score,
      }));
    },
  });

  const allPodcastShowRankers: IExternalPodcastRanker[] = [
    {
      name: 'Show Total Hours (Baseline)',
      rankShowLevel: ({ candidates }) =>
        [...candidates]
          .map((c) => {
            const sk = normalizeShowKey(c.showName);
            return { uri: c.uri, showKey: sk, score: trainShowHours.get(sk) ?? 0 };
          })
          .sort((a, b) => b.score - a.score || a.showKey.localeCompare(b.showKey)),
    },
    {
      name: 'Show Decayed Hours (90d Half-Life)',
      rankShowLevel: ({ candidates }) =>
        [...candidates]
          .map((c) => {
            const sk = normalizeShowKey(c.showName);
            return { uri: c.uri, showKey: sk, score: trainShowRecentHours.get(sk) ?? 0 };
          })
          .sort((a, b) => b.score - a.score || a.showKey.localeCompare(b.showKey)),
    },
    makePodcastShowRanker(
      'Podcast Default (decayed_show_hours_90d, Compact)',
      compactProfile,
      'decayed_show_hours_90d',
    ),
    ...externalPodRankers,
    makePodcastShowRanker(
      'V3 Adaptive Podcast (Compact, Opt-in)',
      compactProfile,
      'v3_adaptive',
    ),
    makePodcastShowRanker(
      'V3 Adaptive Podcast (Verbose Reference)',
      verboseProfile,
      'v3_adaptive',
    ),
  ];

  const podShowOverall = new Map<string, IPodAcc>();
  const podShowArchive = new Map<string, IPodAcc>();
  const podShowObserver = new Map<string, IPodAcc>();
  for (const r of allPodcastShowRankers) {
    podShowOverall.set(r.name, createPodAcc());
    podShowArchive.set(r.name, createPodAcc());
    podShowObserver.set(r.name, createPodAcc());
  }

  // Filter to meaningful podcast plays (>= 3 min listened)
  const testPodcastEngaged = testPodcast.filter((p) => p.msPlayed >= 180_000);
  const eligiblePodShowEvents: IPodcastInteraction[] = [];
  let coldStartUnseenShowEvents = 0;

  for (const ev of testPodcastEngaged) {
    const sk = normalizeShowKey(ev.showName);
    if (!sk) continue;
    if (!trainShowNames.has(sk)) {
      coldStartUnseenShowEvents += 1;
      continue;
    }
    eligiblePodShowEvents.push(ev);
  }

  const evalPodShowEvents = Number.isFinite(maxPodcastEvalSessions)
    ? eligiblePodShowEvents.slice(0, maxPodcastEvalSessions)
    : eligiblePodShowEvents;

  const recentShowsWindow: string[] = [];
  const evalPodShowTimestamps: number[] = [];
  const evalPodShowBySource: ISourceBreakdownCounts = { archive: 0, observer: 0 };

  for (const ev of evalPodShowEvents) {
    const targetShowKey = normalizeShowKey(ev.showName);
    if (!targetShowKey) continue;

    // Equal as-of-time candidate builder: identical metadata schema for target & every distractor!
    const neutralReleaseDate = new Date(ev.timestampMs - 7 * 86_400_000).toISOString().slice(0, 10);
    const makeEqualShowCandidate = (sk: string): IPodcastCandidate => {
      const showName = trainShowNames.get(sk)!;
      const typicalMin = trainShowTypicalMin.get(sk) ?? 35;
      return {
        uri: `spotify:episode:asof_show_${sk}`,
        title: showName,
        showName,
        durationMs: typicalMin * 60_000,
        releaseDate: neutralReleaseDate,
        fullyPlayed: null,
        resumePositionMs: null,
      };
    };

    const selectedShowKeys = new Set<string>([targetShowKey]);
    for (const sk of topTrainShowKeys) {
      if (selectedShowKeys.size >= podcastPoolSize) break;
      selectedShowKeys.add(sk);
    }
    let pGuard = 0;
    while (selectedShowKeys.size < podcastPoolSize && knownTrainShows.length > 0 && pGuard < 400) {
      pGuard += 1;
      const [sk] = knownTrainShows[Math.floor(rng() * knownTrainShows.length)]!;
      selectedShowKeys.add(sk);
    }

    // Shuffle deterministically so index 0 is NEVER biased toward the target!
    const shuffledShowKeys = deterministicShuffle([...selectedShowKeys], rng);
    const podCandidates = shuffledShowKeys.map(makeEqualShowCandidate);
    const expectedPoolSize = podCandidates.length;
    const posSet = new Set<string>([targetShowKey]);
    const recentCtx = recentShowsWindow.slice(-4);

    evalPodShowTimestamps.push(ev.timestampMs);
    if (ev.source === 'observer') evalPodShowBySource.observer += 1;
    else evalPodShowBySource.archive += 1;

    for (const ranker of allPodcastShowRankers) {
      const start = performance.now();
      const ranked = ranker.rankShowLevel({
        candidates: podCandidates,
        recentShowNames: recentCtx,
        nowMs: ev.timestampMs,
        timeZone,
      });
      const elapsed = performance.now() - start;

      const rankedShows = ranked.map((r) => r.showKey);
      const returnedSet = new Set(rankedShows);
      const missingCount = Math.max(0, expectedPoolSize - returnedSet.size);
      const filteredTarget = returnedSet.has(targetShowKey) ? 0 : 1;

      const h3 = hitAtK(rankedShows, posSet, 3);
      const h5 = hitAtK(rankedShows, posSet, 5);
      const n5 = ndcgAtK(rankedShows, posSet, 5);
      const mrr = mrrScore(rankedShows, posSet);

      const targets = [podShowOverall.get(ranker.name)!];
      if (ev.source === 'observer') targets.push(podShowObserver.get(ranker.name)!);
      else targets.push(podShowArchive.get(ranker.name)!);

      for (const acc of targets) {
        acc.latencyMsSum += elapsed;
        acc.queries += 1;
        acc.hit3Sum += h3;
        acc.hit5Sum += h5;
        acc.ndcg5Sum += n5;
        acc.mrrSum += mrr;
        acc.totalPoolCandidates += expectedPoolSize;
        acc.missingCandidates += missingCount;
        acc.filteredOutTargets += filteredTarget;
      }
    }

    recentShowsWindow.push(ev.showName);
  }

  // ---- Podcast Task B: As-Of-Time Exact Episode Resume Ranking --------------
  // Strictly evaluates ONLY episodes already started before splitMs against other
  // episodes already known before splitMs, using ONLY as-of-split metadata.
  const asOfEpisodesList = [...trainEpisodesByUri.values()]
    .filter((ep) => !ep.anyTrackDone)
    .sort((a, b) => b.lastPlayedMs - a.lastPlayedMs);

  const eligibleResumeEvents: IPodcastInteraction[] = [];
  let futureUnseenEpisodeEvents = 0;
  for (const ev of testPodcastEngaged) {
    const asOfEp = trainEpisodesByUri.get(ev.uri);
    if (asOfEp && !asOfEp.anyTrackDone) {
      eligibleResumeEvents.push(ev);
    } else {
      futureUnseenEpisodeEvents += 1;
    }
  }

  const evalResumeEvents = Number.isFinite(maxPodcastEvalSessions)
    ? eligibleResumeEvents.slice(0, maxPodcastEvalSessions)
    : eligibleResumeEvents;

  const makePodcastResumeRanker = (
    name: string,
    targetProfile: IEngineProfileV3,
    rankingStrategy: TPodcastRankingStrategy,
  ) => ({
    name,
    rank: (candidates: IPodcastCandidate[], recentShows: string[], nowMs: number): string[] => {
      const res = rankPodcastCandidates(targetProfile, {
        candidates,
        mode: 'resume',
        rankingStrategy,
        limit: candidates.length,
        nowMs,
        timeZone,
        recentShowNames: recentShows,
        excludeCompleted: false,
        maxPerShow: 3,
      });
      return res.recommendations.map((r) => r.candidate.uri);
    },
  });

  const epResumeRankers: Array<{
    name: string;
    rank: (candidates: IPodcastCandidate[], recentShows: string[], nowMs: number) => string[];
  }> = [
    {
      name: 'Most Recently Played Episode (Baseline)',
      rank: (candidates) =>
        [...candidates]
          .sort((a, b) => {
            const la = trainEpisodesByUri.get(a.uri)?.lastPlayedMs ?? 0;
            const lb = trainEpisodesByUri.get(b.uri)?.lastPlayedMs ?? 0;
            return lb - la || a.uri.localeCompare(b.uri);
          })
          .map((c) => c.uri),
    },
    makePodcastResumeRanker(
      'Podcast Default Resume (decayed_show_hours_90d, Compact)',
      compactProfile,
      'decayed_show_hours_90d',
    ),
    makePodcastResumeRanker(
      'V3 Adaptive Podcast Resume (Compact, Opt-in)',
      compactProfile,
      'v3_adaptive',
    ),
    makePodcastResumeRanker(
      'V3 Adaptive Podcast Resume (Verbose Reference)',
      verboseProfile,
      'v3_adaptive',
    ),
  ];

  const epResumeAccs = new Map<string, IEpResumeAcc>();
  for (const r of epResumeRankers) epResumeAccs.set(r.name, createEpResumeAcc());
  const evalResumeTimestamps: number[] = [];
  const evalResumeBySource: ISourceBreakdownCounts = { archive: 0, observer: 0 };

  for (const ev of evalResumeEvents) {
    const targetEp = trainEpisodesByUri.get(ev.uri);
    if (!targetEp) continue;

    // Candidate pool strictly from as-of-split episodes (target + recent as-of episodes)
    const poolUris = new Set<string>([targetEp.uri]);
    for (const ep of asOfEpisodesList) {
      if (poolUris.size >= Math.min(20, podcastPoolSize)) break;
      poolUris.add(ep.uri);
    }
    if (poolUris.size < 2) continue;

    // Offline replay supplies simulated as-of-split resume_point (live production ALWAYS requires real Spotify getEpisode verification)
    const epCandidates = deterministicShuffle([...poolUris], rng).map((uri): IPodcastCandidate => {
      const ep = trainEpisodesByUri.get(uri)!;
      const typicalMin = trainShowTypicalMin.get(ep.showKey) ?? 35;
      const durMs = ep.durationMs ?? typicalMin * 60_000;
      const simulatedPosMs = Math.max(30_000, Math.min(ep.totalListenedMs, Math.round(durMs * 0.92)));
      return {
        uri: ep.uri,
        title: ep.title,
        showName: ep.showName,
        durationMs: durMs,
        fullyPlayed: false,
        resumePositionMs: simulatedPosMs,
      };
    });

    evalResumeTimestamps.push(ev.timestampMs);
    if (ev.source === 'observer') evalResumeBySource.observer += 1;
    else evalResumeBySource.archive += 1;

    const posSet = new Set<string>([targetEp.uri]);
    for (const ranker of epResumeRankers) {
      const start = performance.now();
      const rankedUris = ranker.rank(epCandidates, [], ev.timestampMs);
      const elapsed = performance.now() - start;

      const returned = new Set(rankedUris);
      const acc = epResumeAccs.get(ranker.name)!;
      acc.latencyMsSum += elapsed;
      acc.queries += 1;
      acc.hit1Sum += hitAtK(rankedUris, posSet, 1);
      acc.hit3Sum += hitAtK(rankedUris, posSet, 3);
      acc.hit5Sum += hitAtK(rankedUris, posSet, 5);
      acc.ndcg5Sum += ndcgAtK(rankedUris, posSet, 5);
      acc.mrrSum += mrrScore(rankedUris, posSet);
      acc.totalPoolCandidates += epCandidates.length;
      acc.missingCandidates += Math.max(0, epCandidates.length - returned.size);
      acc.filteredOutTargets += returned.has(targetEp.uri) ? 0 : 1;
    }
  }

  const countBySource = <T extends { source: string }>(items: T[]): ISourceBreakdownCounts => {
    let archive = 0;
    let observer = 0;
    for (const item of items) {
      if (item.source === 'observer') observer += 1;
      else archive += 1;
    }
    return { archive, observer };
  };

  return {
    windowName,
    methodologyNote:
      'Offline target-injected sampled-candidate ranking benchmark (NOT live end-to-end recommendation accuracy). Default evaluation runs on the packed->unpacked compact production profile alongside a verbose reference. Previously inspected windows (including Archive validation and December 2026 Observer) are no longer blind — new future listening sessions must be reserved for truly prospective evaluation.',
    splitIso: new Date(splitMs).toISOString(),
    evalWindowStartIso: new Date(evalStartMs).toISOString(),
    evalWindowEndIso: Number.isFinite(evalEndMs) ? new Date(evalEndMs).toISOString() : null,
    timeZone,
    trainDateRange: dateRangeOf([
      ...trainMusic.map((m) => m.timestampMs),
      ...trainPodcast.map((p) => p.timestampMs),
    ]),
    testDateRange: dateRangeOf([
      ...testMusic.map((m) => m.timestampMs),
      ...testPodcast.map((p) => p.timestampMs),
    ]),
    trainCounts: {
      music: trainMusic.length,
      podcast: trainPodcast.length,
      musicBySource: countBySource(trainMusic),
      podcastBySource: countBySource(trainPodcast),
    },
    testCounts: {
      music: testMusic.length,
      podcast: testPodcast.length,
      musicBySource: countBySource(testMusic),
      podcastBySource: countBySource(testPodcast),
    },
    coverage: {
      music: {
        eligibleSessions: eligibleMusicSessions.length,
        evaluatedSessions: evaluatedMusicTimestamps.length,
        evaluatedDateRange: dateRangeOf(evaluatedMusicTimestamps),
        evaluatedBySource: evaluatedMusicBySource,
        eligibleBySource: eligibleMusicBySource,
      },
      podcastShowLevel: {
        taskType: 'offline_sampled_show_ranking',
        eligibleEvents: eligiblePodShowEvents.length,
        evaluatedEvents: evalPodShowTimestamps.length,
        coldStartUnseenShowEvents,
        evaluatedDateRange: dateRangeOf(evalPodShowTimestamps),
        evaluatedBySource: evalPodShowBySource,
      },
      podcastEpisodeResume: {
        taskType: 'offline_asof_episode_resume_ranking',
        simulatedAsOfResumePoint: true,
        eligibleResumedEvents: eligibleResumeEvents.length,
        evaluatedResumedEvents: evalResumeTimestamps.length,
        futureUnseenEpisodeEvents,
        evaluatedDateRange: dateRangeOf(evalResumeTimestamps),
        evaluatedBySource: evalResumeBySource,
      },
    },
    profileBuildMs,
    compactProfileSize,
    music: allMusicRankers.map((r) => finalizeMusicAcc(r.name, musicOverall.get(r.name)!)),
    musicBySource: {
      archive: allMusicRankers.map((r) => finalizeMusicAcc(r.name, musicArchive.get(r.name)!)),
      observer: allMusicRankers.map((r) => finalizeMusicAcc(r.name, musicObserver.get(r.name)!)),
    },
    podcastShowLevel: allPodcastShowRankers.map((r) => finalizePodAcc(r.name, podShowOverall.get(r.name)!)),
    podcastShowLevelBySource: {
      archive: allPodcastShowRankers.map((r) => finalizePodAcc(r.name, podShowArchive.get(r.name)!)),
      observer: allPodcastShowRankers.map((r) => finalizePodAcc(r.name, podShowObserver.get(r.name)!)),
    },
    podcastEpisodeResume: epResumeRankers.map((r) => finalizeEpResumeAcc(r.name, epResumeAccs.get(r.name)!)),
  };
}

// ---- Compact Production Profile Parity & Drift Audit -----------------------

function compareRankedLists(
  verboseItems: Array<{ uri: string; score: number }>,
  compactItems: Array<{ uri: string; score: number }>,
  topK: number,
): {
  exactOrder: boolean;
  top1Match: boolean;
  topKOverlap: number;
  maxScoreDiff: number;
  scoreDiffSum: number;
  scoreDiffCount: number;
} {
  const vTop = verboseItems.slice(0, topK);
  const cTop = compactItems.slice(0, topK);
  const k = Math.max(vTop.length, cTop.length);

  let exactOrder = vTop.length === cTop.length;
  if (exactOrder) {
    for (let i = 0; i < vTop.length; i += 1) {
      if (vTop[i]!.uri !== cTop[i]!.uri) {
        exactOrder = false;
        break;
      }
    }
  }

  const top1Match =
    vTop.length === 0 && cTop.length === 0
      ? true
      : Boolean(vTop[0] && cTop[0] && vTop[0].uri === cTop[0].uri);

  const cMap = new Map<string, number>();
  for (const item of cTop) cMap.set(item.uri, item.score);

  let overlap = 0;
  let maxScoreDiff = 0;
  let scoreDiffSum = 0;
  let scoreDiffCount = 0;
  for (const item of vTop) {
    const cs = cMap.get(item.uri);
    if (cs !== undefined) {
      overlap += 1;
      const diff = Math.abs(item.score - cs);
      if (diff > maxScoreDiff) maxScoreDiff = diff;
      scoreDiffSum += diff;
      scoreDiffCount += 1;
    }
  }

  return {
    exactOrder,
    top1Match,
    topKOverlap: k > 0 ? overlap / k : 1,
    maxScoreDiff,
    scoreDiffSum,
    scoreDiffCount,
  };
}

function summarizeParityDomain(
  comparisons: Array<ReturnType<typeof compareRankedLists>>,
  topK: number,
  tolerances: ICompactParityTolerances,
): ICompactParityDomainReport {
  const n = comparisons.length;
  let exactTopKOrderMatches = 0;
  let top1AgreementCount = 0;
  let overlapSum = 0;
  let maxSharedScoreDiff = 0;
  let diffSum = 0;
  let diffCount = 0;

  for (const c of comparisons) {
    if (c.exactOrder) exactTopKOrderMatches += 1;
    if (c.top1Match) top1AgreementCount += 1;
    overlapSum += c.topKOverlap;
    if (c.maxScoreDiff > maxSharedScoreDiff) maxSharedScoreDiff = c.maxScoreDiff;
    diffSum += c.scoreDiffSum;
    diffCount += c.scoreDiffCount;
  }

  const top1AgreementRate = n > 0 ? top1AgreementCount / n : 1;
  const avgTopKOverlap = n > 0 ? overlapSum / n : 1;
  const meanSharedScoreDiff = diffCount > 0 ? diffSum / diffCount : 0;

  const withinTolerance =
    maxSharedScoreDiff <= tolerances.maxSharedScoreDiff &&
    avgTopKOverlap >= tolerances.minAvgTopKOverlap &&
    top1AgreementRate >= tolerances.minTop1AgreementRate;

  return {
    queriesEvaluated: n,
    topK,
    exactTopKOrderMatches,
    exactTopKOrderRate: roundNum(n > 0 ? exactTopKOrderMatches / n : 1, 4),
    top1AgreementCount,
    top1AgreementRate: roundNum(top1AgreementRate, 4),
    avgTopKOverlap: roundNum(avgTopKOverlap, 4),
    maxSharedScoreDiff: roundNum(maxSharedScoreDiff, 4),
    meanSharedScoreDiff: roundNum(meanSharedScoreDiff, 5),
    rankingChangesCount: n - exactTopKOrderMatches,
    tolerances,
    withinTolerance,
  };
}

/**
 * Quantifies ranking & score drift between the verbose in-memory profile and the
 * actual packed -> unpacked compact production profile across deterministic randomized
 * candidate sets drawn from the profile's catalog.
 *
 * Does NOT claim universal bit-exact ordering; checks drift against documented quality tolerances.
 */
export function runCompactParityAudit(
  verboseProfile: IEngineProfileV3,
  options: ICompactParityAuditOptions = {},
): ICompactParityAuditReport {
  const queryCount = Math.max(1, options.queryCount ?? 20);
  const musicPoolSize = Math.max(10, options.musicPoolSize ?? 60);
  const podcastPoolSize = Math.max(6, options.podcastPoolSize ?? 30);
  const topK = Math.max(1, options.topK ?? 10);
  const seed = options.seed ?? 20261226;
  const tolerances: ICompactParityTolerances = {
    maxSharedScoreDiff: options.tolerances?.maxSharedScoreDiff ?? 0.02,
    minAvgTopKOverlap: options.tolerances?.minAvgTopKOverlap ?? 0.9,
    minTop1AgreementRate: options.tolerances?.minTop1AgreementRate ?? 0.85,
  };

  const { profile: compactProfile, size: compactProfileSize } =
    roundTripCompactProfileV3(verboseProfile);
  const rng = createRng(seed);

  const musicCatalog: IMusicCandidate[] = Object.values(verboseProfile.music.tracks).map((t) => ({
    uri: t.uri,
    title: t.title,
    artist: t.artist,
    ...(t.album ? { album: t.album } : {}),
    ...(t.durationMs ? { durationMs: t.durationMs } : {}),
  }));

  const podcastCatalog: IPodcastCandidate[] = Object.values(verboseProfile.podcast.episodes).map(
    (ep) => ({
      uri: ep.uri,
      title: ep.title,
      showName: ep.showName,
      durationMs:
        ep.durationMs ??
        Math.round((verboseProfile.podcast.shows[ep.showKey]?.typicalDurationMinutes ?? 35) * 60_000),
      releaseDate: new Date(ep.lastPlayedMs).toISOString().slice(0, 10),
      fullyPlayed: false,
      resumePositionMs: 0,
    }),
  );

  const musicComparisons: Array<ReturnType<typeof compareRankedLists>> = [];
  if (musicCatalog.length > 0) {
    for (let q = 0; q < queryCount; q += 1) {
      const shuffled = deterministicShuffle(musicCatalog, rng);
      const pool = shuffled.slice(0, Math.min(musicPoolSize, shuffled.length));
      const nowMs = verboseProfile.asOfMs + (q + 1) * 3_600_000;
      const contextPlays: IMusicSessionEvent[] = shuffled
        .slice(Math.min(musicPoolSize, shuffled.length), Math.min(musicPoolSize + 2, shuffled.length))
        .map((c, idx) => ({
          uri: c.uri,
          title: c.title,
          artist: c.artist,
          playedAtMs: nowMs - (2 - idx) * 180_000,
          signal: 0.85,
        }));

      const vRes = rankMusicCandidates(verboseProfile, {
        candidates: pool,
        mode: 'adaptive',
        limit: topK,
        nowMs,
        timeZone: verboseProfile.timeZone,
        recentPlays: contextPlays,
      });
      const cRes = rankMusicCandidates(compactProfile, {
        candidates: pool,
        mode: 'adaptive',
        limit: topK,
        nowMs,
        timeZone: compactProfile.timeZone,
        recentPlays: contextPlays,
      });

      musicComparisons.push(
        compareRankedLists(
          vRes.recommendations.map((r) => ({ uri: r.candidate.uri, score: r.score })),
          cRes.recommendations.map((r) => ({ uri: r.candidate.uri, score: r.score })),
          topK,
        ),
      );
    }
  }

  const podDefaultComparisons: Array<ReturnType<typeof compareRankedLists>> = [];
  const podV3Comparisons: Array<ReturnType<typeof compareRankedLists>> = [];
  if (podcastCatalog.length > 0) {
    for (let q = 0; q < queryCount; q += 1) {
      const shuffled = deterministicShuffle(podcastCatalog, rng);
      const pool = shuffled.slice(0, Math.min(podcastPoolSize, shuffled.length));
      const nowMs = verboseProfile.asOfMs + (q + 1) * 3_600_000;

      for (const [strategy, bucket] of [
        ['decayed_show_hours_90d', podDefaultComparisons],
        ['v3_adaptive', podV3Comparisons],
      ] as const) {
        const vRes = rankPodcastCandidates(verboseProfile, {
          candidates: pool,
          mode: 'auto',
          rankingStrategy: strategy,
          limit: topK,
          nowMs,
          timeZone: verboseProfile.timeZone,
          excludeCompleted: false,
        });
        const cRes = rankPodcastCandidates(compactProfile, {
          candidates: pool,
          mode: 'auto',
          rankingStrategy: strategy,
          limit: topK,
          nowMs,
          timeZone: compactProfile.timeZone,
          excludeCompleted: false,
        });

        bucket.push(
          compareRankedLists(
            vRes.recommendations.map((r) => ({ uri: r.candidate.uri, score: r.score })),
            cRes.recommendations.map((r) => ({ uri: r.candidate.uri, score: r.score })),
            topK,
          ),
        );
      }
    }
  }

  const music = summarizeParityDomain(musicComparisons, topK, tolerances);
  const podcastDefault90d = summarizeParityDomain(podDefaultComparisons, topK, tolerances);
  const podcastV3Adaptive = summarizeParityDomain(podV3Comparisons, topK, tolerances);

  return {
    note: 'Compact profile quantization intentionally trades minor floating-point rounding drift for ~84% size reduction to fit Cloudflare Worker limits; universal bit-exact ordering is NOT claimed. Quality is verified against documented score-deviation and top-K overlap tolerances.',
    seed,
    queryCount,
    topK,
    compactProfileSize,
    music,
    podcastDefault90d,
    podcastV3Adaptive,
    allWithinTolerance:
      music.withinTolerance &&
      podcastDefault90d.withinTolerance &&
      podcastV3Adaptive.withinTolerance,
  };
}

