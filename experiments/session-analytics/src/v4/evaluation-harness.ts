// Rigorous Chronological Rolling-Origin Evaluation Harness for V4 Challengers.
// Enforces:
// 1. Expanding chronological rolling-origin folds with STRICT training-only feature construction.
// 2. Separate Independent Candidate Retrieval Audit (NO target injection) vs
//    End-to-End Retrieve->Rank (NO target injection) vs Fixed-Pool Identical-Candidates Ranking.
// 3. Separate task slices: next_item, intentional_listening, rediscovery (>=60d), diversity.
// 4. Apples-to-apples comparison on identical pools against Popularity, Recency, Real V1,
//    Real V2, Real V2 Adaptive, V3 Compact, V4 Sequence, V4 GBDT, and V4 Hybrid.
// 5. Paired bootstrap 95% CIs, two-sided p-values, per-session win/tie/loss & quantiles,
//    concrete diagnosed failure cases, feature-group ablations, and portability/cost profiling.
// 6. Strict separation of Archive rolling folds, previously-inspected December 2026 Observer
//    diagnostic, and genuinely new prospective Observer sessions (> 2026-12-31).

import { performance } from 'node:perf_hooks';
import { rankMusicCandidates } from '../../../../src/recommendation/v3/music-ranker.js';
import {
  buildCanonicalTrackKey,
  normalizeShowKey,
  roundNum,
  splitArtistCredits,
} from '../../../../src/recommendation/v3/normalize.js';
import { rankPodcastCandidates } from '../../../../src/recommendation/v3/podcast-ranker.js';
import {
  buildEngineProfileV3,
  roundTripCompactProfileV3,
} from '../../../../src/recommendation/v3/profile-io.js';
import type {
  IEngineProfileV3,
  IMusicCandidate,
  IMusicInteraction,
  IMusicSessionEvent,
  IPodcastCandidate,
  IPodcastInteraction,
} from '../../../../src/recommendation/v3/types.js';
import { buildRealV1AndV2Rankers } from '../v3-benchmark-cli.js';
import {
  buildMusicLtrTrainingGroups,
  scoreGbdt,
  trainMusicGbdtChallenger,
  trainPairwiseGbdtLtr,
  type IGbdtModelArtifact,
} from './gbdt-ltr.js';
import {
  buildFeatureMask,
  extractMusicFeatureVector,
  MUSIC_FEATURE_NAMES,
  prepareMusicQueryContext,
  type TMusicFeatureGroup,
} from './music-features.js';
import {
  extractPodcastEpisodeFeatures,
  getMaxDecayedShowHours90d,
  scorePodcastGbdt,
  scorePodcastRidge,
  trainPodcastEpisodeChallengers,
} from './podcast-challengers.js';
import {
  buildAsOfCatalogIndex,
  retrieveMusicCandidates,
  type TRetrievalStrategyName,
} from './retrieval.js';
import {
  SessionSequenceIndex,
  trainSessionSequenceModel,
  type ISequenceModelArtifact,
} from './sequence-model.js';
import { classifyMusicSignal, isRediscoveryEvent } from './signal-taxonomy.js';

export interface IBootstrapDeltaSummary {
  baselineModel: string;
  challengerModel: string;
  metric: string;
  sampleSize: number;
  baselineMean: number;
  challengerMean: number;
  meanDelta: number;
  ci95Low: number;
  ci95High: number;
  twoSidedPValue: number;
  wins: number;
  ties: number;
  losses: number;
  perSessionQuantiles: { p10: number; median: number; p90: number };
}

export interface IRetrievalAuditRow {
  strategy: TRetrievalStrategyName;
  evaluatedSessions: number;
  recallAt20: number;
  recallAt50: number;
  recallAt100: number;
  recallAt200: number;
  recallAt500: number;
  intentionalRecallAt200: number;
  rediscoveryRecallAt200: number;
  avgLatencyMs: number;
  channelHitShares: Record<string, number>;
}

export interface IRankingModelSummary {
  model: string;
  evaluatedSessions: number;
  ndcgAt10: number;
  mrr: number;
  hitRateAt5: number;
  hitRateAt10: number;
  intentionalNdcgAt10: number;
  intentionalPairwiseAgreement: number;
  intentionalPairsEvaluated: number;
  rediscoveryHitRateAt10: number;
  rediscoverySessions: number;
  avgUniqueArtistsAt10: number;
  avgIntraListDiversity: number;
  uniqueRecommendedTracks: number;
  avgQueryLatencyMs: number;
}

export interface IFailureCaseReport {
  foldName: string;
  sessionIso: string;
  prefixArtists: string[];
  missedTargetTitle: string;
  missedTargetArtist: string;
  inAsOfCatalog: boolean;
  v3StaticRetrievalRank: number | null;
  v4RetrievalRank: number | null;
  v3Rank: number | null;
  v4HybridRank: number | null;
  diagnosis:
    | 'cold_start_unseen_track'
    | 'retrieval_miss'
    | 'session_shift_miss'
    | 'long_term_prior_dominance'
    | 'explicit_skip_confusion';
}

export interface IPodcastExactEpisodeSummary {
  model: string;
  evaluatedQueries: number;
  smallSampleWarning: boolean;
  episodeHitAt1: number;
  episodeHitAt3: number;
  episodeHitAt5: number;
  ndcgAt5: number;
  mrr: number;
  avgTop1TopicScore: number;
  avgTop1DurationFit: number;
  avgTop1Freshness: number;
  resumeHitAt1: number;
  resumeQueries: number;
  novelShowShareAt5: number;
  avgQueryLatencyMs: number;
}

export interface IAblationRow {
  variant: string;
  disabledGroup: string;
  endToEndNdcgAt10: number;
  deltaVsFullHybrid: number;
  mrr: number;
  intentionalPairwiseAgreement: number;
}

export interface IPortabilityProfile {
  v3CompactProfileBytes: number;
  v4SequenceArtifactBytes: number;
  v4GbdtArtifactBytes: number;
  combinedV4Bytes: number;
  workerLimitBytes: number;
  withinWorkerLimit: boolean;
  coldStartParseInitMs: number;
  warmQueryLatencyP50Ms: number;
  warmQueryLatencyP95Ms: number;
  edgePortableZeroNodeDeps: true;
}

export interface IPromotionDecision {
  musicDecision: 'promote_challenger' | 'retain_v3';
  podcastDecision: 'promote_challenger' | 'retain_decayed_show_hours_90d';
  datasetKind: 'real_snapshot' | 'synthetic_dry_run';
  reasons: string[];
}

export interface IRollingFoldResult {
  foldName: string;
  splitIso: string;
  evalStartIso: string;
  evalEndIso: string;
  trainMusicCount: number;
  evalMusicCount: number;
  evalSessionsTotal: number;
  coldStartUnseenTargetRate: number;
  retrievalAudit: IRetrievalAuditRow[];
  endToEndRanking: IRankingModelSummary[];
  fixedPoolRanking: IRankingModelSummary[];
  podcastExactEpisode: IPodcastExactEpisodeSummary[];
  topLearnedFeatures: IGbdtModelArtifact['featureImportance'];
}

export interface IV4EvaluationReport {
  generatedAtIso: string;
  datasetKind: 'real_snapshot' | 'synthetic_dry_run';
  timeZone: string;
  evaluationIntegrityNote: string;
  prospectiveSessionCount: number;
  rollingFolds: IRollingFoldResult[];
  aggregateRetrieval: IRetrievalAuditRow[];
  aggregateEndToEnd: IRankingModelSummary[];
  aggregateFixedPool: IRankingModelSummary[];
  aggregatePodcast: IPodcastExactEpisodeSummary[];
  statisticalTests: {
    endToEndSequenceVsV3Static: IBootstrapDeltaSummary;
    endToEndHybridVsV3Static: IBootstrapDeltaSummary;
    endToEndHybridVsV3WithV4Retrieval: IBootstrapDeltaSummary;
    fixedPoolHybridVsV3: IBootstrapDeltaSummary;
    podcastRidgeVs90d: IBootstrapDeltaSummary;
    podcastGbdtVs90d: IBootstrapDeltaSummary;
  };
  retrospectiveObserverDiagnostic: IRollingFoldResult | null;
  ablations: IAblationRow[];
  failureCases: IFailureCaseReport[];
  portability: IPortabilityProfile;
  promotionDecision: IPromotionDecision;
}

function createDetRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deterministicShuffle<T>(items: T[], seed: number): T[] {
  const arr = [...items];
  const rng = createDetRng(seed);
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx]!;
}

/**
 * Deterministic paired bootstrap test comparing challenger vs baseline across per-session scores.
 */
export function bootstrapPairedDelta(
  baselineModel: string,
  challengerModel: string,
  metric: string,
  baselineScores: number[],
  challengerScores: number[],
  resamples = 1000,
  seed = 1337,
): IBootstrapDeltaSummary {
  const n = Math.min(baselineScores.length, challengerScores.length);
  if (n === 0) {
    return {
      baselineModel,
      challengerModel,
      metric,
      sampleSize: 0,
      baselineMean: 0,
      challengerMean: 0,
      meanDelta: 0,
      ci95Low: 0,
      ci95High: 0,
      twoSidedPValue: 1,
      wins: 0,
      ties: 0,
      losses: 0,
      perSessionQuantiles: { p10: 0, median: 0, p90: 0 },
    };
  }

  let baseSum = 0;
  let chalSum = 0;
  let wins = 0;
  let ties = 0;
  let losses = 0;
  const deltas: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const b = baselineScores[i]!;
    const c = challengerScores[i]!;
    baseSum += b;
    chalSum += c;
    const d = c - b;
    deltas.push(d);
    if (d > 1e-6) wins += 1;
    else if (d < -1e-6) losses += 1;
    else ties += 1;
  }

  const baseMean = baseSum / n;
  const chalMean = chalSum / n;
  const meanDelta = chalMean - baseMean;

  const rng = createDetRng(seed);
  const bootMeans: number[] = [];
  let geZero = 0;
  let leZero = 0;

  for (let b = 0; b < resamples; b += 1) {
    let s = 0;
    for (let i = 0; i < n; i += 1) {
      s += deltas[Math.floor(rng() * n)]!;
    }
    const m = s / n;
    bootMeans.push(m);
    if (m >= 0) geZero += 1;
    if (m <= 0) leZero += 1;
  }
  bootMeans.sort((a, b) => a - b);
  const sortedDeltas = [...deltas].sort((a, b) => a - b);

  // Two-sided bootstrap p-value
  const tail = Math.min(geZero, leZero) / resamples;
  const pVal = Math.min(1, Math.max(1 / resamples, 2 * tail));

  return {
    baselineModel,
    challengerModel,
    metric,
    sampleSize: n,
    baselineMean: roundNum(baseMean, 4),
    challengerMean: roundNum(chalMean, 4),
    meanDelta: roundNum(meanDelta, 4),
    ci95Low: roundNum(percentile(bootMeans, 0.025), 4),
    ci95High: roundNum(percentile(bootMeans, 0.975), 4),
    twoSidedPValue: roundNum(pVal, 4),
    wins,
    ties,
    losses,
    perSessionQuantiles: {
      p10: roundNum(percentile(sortedDeltas, 0.1), 4),
      median: roundNum(percentile(sortedDeltas, 0.5), 4),
      p90: roundNum(percentile(sortedDeltas, 0.9), 4),
    },
  };
}

function sessionizeMusic(events: IMusicInteraction[], gapMinutes = 30): IMusicInteraction[][] {
  const sorted = [...events].sort((a, b) => a.timestampMs - b.timestampMs);
  const gapMs = gapMinutes * 60_000;
  const out: IMusicInteraction[][] = [];
  let cur: IMusicInteraction[] = [];
  for (const ev of sorted) {
    if (cur.length > 0 && ev.timestampMs - cur[cur.length - 1]!.timestampMs > gapMs) {
      out.push(cur);
      cur = [];
    }
    cur.push(ev);
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

interface ISessionEvalCase {
  foldName: string;
  queryNowMs: number;
  recentPlays: IMusicSessionEvent[];
  prefixCanonicals: Set<string>;
  prefixArtists: string[];
  positiveTargets: Map<string, { cand: IMusicCandidate; isIntentional: boolean; isRediscovery: boolean }>;
  explicitSkipCanonicals: Set<string>;
}

function buildSessionEvalCases(
  foldName: string,
  evalMusic: IMusicInteraction[],
  profile: IEngineProfileV3,
  maxSessions: number,
): { cases: ISessionEvalCase[]; totalEligible: number; unseenTargetRate: number } {
  const sessions = sessionizeMusic(evalMusic, 30);
  const allCases: ISessionEvalCase[] = [];
  let totalTargetItems = 0;
  let unseenTargetItems = 0;

  for (const sess of sessions) {
    if (sess.length < 3) continue;
    const prefixLen = Math.min(4, Math.max(2, Math.floor(sess.length * 0.35)));
    const prefix = sess.slice(0, prefixLen);
    const tail = sess.slice(prefixLen, prefixLen + 8);
    if (tail.length === 0) continue;

    const seenPrefix = new Set<string>();
    const prefixCanonicals = new Set<string>();
    const prefixArtists: string[] = [];
    const recentPlays: IMusicSessionEvent[] = [];

    for (const ev of prefix) {
      const sig = classifyMusicSignal(ev, { priorSessionUris: seenPrefix });
      seenPrefix.add(ev.uri);
      const ck = buildCanonicalTrackKey(ev.title, ev.artist);
      prefixCanonicals.add(ck);
      if (sig.isPositive && !prefixArtists.includes(ev.artist)) {
        prefixArtists.push(ev.artist);
      }
      recentPlays.push({
        uri: ev.uri,
        title: ev.title,
        artist: ev.artist,
        artists: ev.artists,
        playedAtMs: ev.timestampMs,
        signal: sig.isPositive ? sig.signedLabel : sig.isExplicitNegative ? sig.signedLabel : 0,
      });
    }

    const queryNowMs = tail[0]!.timestampMs;
    const positiveTargets = new Map<
      string,
      { cand: IMusicCandidate; isIntentional: boolean; isRediscovery: boolean }
    >();
    const explicitSkipCanonicals = new Set<string>();

    for (const ev of tail) {
      const ck = buildCanonicalTrackKey(ev.title, ev.artist);
      if (!ck || prefixCanonicals.has(ck)) continue;
      const sig = classifyMusicSignal(ev, { priorSessionUris: seenPrefix });
      seenPrefix.add(ev.uri);

      if (sig.isPositive && !positiveTargets.has(ck)) {
        const canonicalUri = profile.music.canonicalToUri[ck];
        const tp = profile.music.tracks[ev.uri] ?? (canonicalUri ? profile.music.tracks[canonicalUri] : undefined);
        totalTargetItems += 1;
        if (!tp) unseenTargetItems += 1;
        const isRedisc = isRediscoveryEvent(tp?.lastPlayedMs, ev.timestampMs, tp?.acceptedCount ?? 0, 60);
        positiveTargets.set(ck, {
          cand: {
            uri: tp?.uri ?? ev.uri,
            title: ev.title,
            artist: ev.artist,
            artists: ev.artists,
            album: ev.album,
            durationMs: ev.durationMs,
            source: 'eval_target',
          },
          isIntentional: sig.isIntentional || sig.isRepeat,
          isRediscovery: isRedisc,
        });
      } else if (sig.kind === 'explicit_skip' && !positiveTargets.has(ck)) {
        explicitSkipCanonicals.add(ck);
      }
    }

    if (positiveTargets.size > 0) {
      allCases.push({
        foldName,
        queryNowMs,
        recentPlays,
        prefixCanonicals,
        prefixArtists,
        positiveTargets,
        explicitSkipCanonicals,
      });
    }
  }

  const stride = Math.max(1, Math.floor(allCases.length / Math.max(1, maxSessions)));
  const sampled: ISessionEvalCase[] = [];
  for (let i = 0; i < allCases.length && sampled.length < maxSessions; i += stride) {
    sampled.push(allCases[i]!);
  }

  return {
    cases: sampled,
    totalEligible: allCases.length,
    unseenTargetRate: totalTargetItems > 0 ? unseenTargetItems / totalTargetItems : 0,
  };
}

interface IRankedScoredItem {
  canonicalKey: string;
  artistKey: string;
  score: number;
}

function evaluateRankedListForSession(
  ranked: IRankedScoredItem[],
  evalCase: ISessionEvalCase,
): {
  ndcgAt10: number;
  mrr: number;
  hitAt5: number;
  hitAt10: number;
  intentionalNdcgAt10: number | null;
  rediscoveryHitAt10: number | null;
  uniqueArtistsAt10: number;
  intraListDiversity: number;
  pairCorrect: number;
  pairTotal: number;
  top10Canonicals: string[];
  bestTargetRank: number | null;
} {
  const posKeys = evalCase.positiveTargets;
  const top10 = ranked.slice(0, 10);

  let dcg = 0;
  let hitAt5 = 0;
  let hitAt10 = 0;
  let mrr = 0;
  let bestTargetRank: number | null = null;

  for (let i = 0; i < ranked.length; i += 1) {
    const ck = ranked[i]!.canonicalKey;
    const hit = posKeys.get(ck);
    if (hit) {
      if (bestTargetRank === null) bestTargetRank = i + 1;
      if (mrr === 0) mrr = 1 / (i + 1);
      if (i < 5) hitAt5 = 1;
      if (i < 10) {
        hitAt10 = 1;
        const gain = hit.isIntentional ? 3 : 1;
        dcg += gain / Math.log2(i + 2);
      }
    }
  }

  const idealGains = [...posKeys.values()]
    .map((v) => (v.isIntentional ? 3 : 1))
    .sort((a, b) => b - a);
  let idcg = 0;
  for (let i = 0; i < Math.min(10, idealGains.length); i += 1) {
    idcg += idealGains[i]! / Math.log2(i + 2);
  }
  const ndcgAt10 = idcg > 0 ? dcg / idcg : 0;

  // Intentional-only slice
  const intentionalKeys = new Set(
    [...posKeys.entries()].filter(([, v]) => v.isIntentional).map(([k]) => k),
  );
  let intentionalNdcgAt10: number | null = null;
  if (intentionalKeys.size > 0) {
    let iDcg = 0;
    let iIdcg = 0;
    for (let i = 0; i < top10.length; i += 1) {
      if (intentionalKeys.has(top10[i]!.canonicalKey)) iDcg += 1 / Math.log2(i + 2);
    }
    for (let i = 0; i < Math.min(10, intentionalKeys.size); i += 1) {
      iIdcg += 1 / Math.log2(i + 2);
    }
    intentionalNdcgAt10 = iIdcg > 0 ? iDcg / iIdcg : 0;
  }

  // Rediscovery-only slice
  const rediscKeys = new Set(
    [...posKeys.entries()].filter(([, v]) => v.isRediscovery).map(([k]) => k),
  );
  let rediscoveryHitAt10: number | null = null;
  if (rediscKeys.size > 0) {
    rediscoveryHitAt10 = top10.some((it) => rediscKeys.has(it.canonicalKey)) ? 1 : 0;
  }

  // Pairwise agreement: positive target vs explicit skip in the same session
  const scoreByKey = new Map<string, number>();
  for (const r of ranked) {
    if (!scoreByKey.has(r.canonicalKey)) scoreByKey.set(r.canonicalKey, r.score);
  }
  let pairCorrect = 0;
  let pairTotal = 0;
  if (evalCase.explicitSkipCanonicals.size > 0) {
    for (const pk of posKeys.keys()) {
      const ps = scoreByKey.get(pk);
      if (ps === undefined) continue;
      for (const nk of evalCase.explicitSkipCanonicals) {
        const ns = scoreByKey.get(nk);
        if (ns === undefined) continue;
        pairTotal += 1;
        if (ps > ns) pairCorrect += 1;
        else if (ps === ns) pairCorrect += 0.5;
      }
    }
  }

  // Diversity
  const artistSet = new Set(top10.map((x) => x.artistKey).filter(Boolean));
  let diffPairs = 0;
  let totalPairs = 0;
  for (let i = 0; i < top10.length; i += 1) {
    for (let j = i + 1; j < top10.length; j += 1) {
      totalPairs += 1;
      if (top10[i]!.artistKey !== top10[j]!.artistKey) diffPairs += 1;
    }
  }

  return {
    ndcgAt10,
    mrr,
    hitAt5,
    hitAt10,
    intentionalNdcgAt10,
    rediscoveryHitAt10,
    uniqueArtistsAt10: artistSet.size,
    intraListDiversity: totalPairs > 0 ? diffPairs / totalPairs : 1,
    pairCorrect,
    pairTotal,
    top10Canonicals: top10.map((x) => x.canonicalKey),
    bestTargetRank,
  };
}

class ModelMetricAccumulator {
  public readonly model: string;
  public ndcgList: number[] = [];
  private mrrSum = 0;
  private hit5Sum = 0;
  private hit10Sum = 0;
  private intNdcgSum = 0;
  private intNdcgCount = 0;
  private rediscSum = 0;
  private rediscCount = 0;
  private uniqArtSum = 0;
  private ildSum = 0;
  private pairCorrect = 0;
  private pairTotal = 0;
  private latencySum = 0;
  private uniqueTracks = new Set<string>();

  public constructor(model: string) {
    this.model = model;
  }

  public record(
    res: ReturnType<typeof evaluateRankedListForSession>,
    latencyMs: number,
  ): void {
    this.ndcgList.push(res.ndcgAt10);
    this.mrrSum += res.mrr;
    this.hit5Sum += res.hitAt5;
    this.hit10Sum += res.hitAt10;
    if (res.intentionalNdcgAt10 !== null) {
      this.intNdcgSum += res.intentionalNdcgAt10;
      this.intNdcgCount += 1;
    }
    if (res.rediscoveryHitAt10 !== null) {
      this.rediscSum += res.rediscoveryHitAt10;
      this.rediscCount += 1;
    }
    this.uniqArtSum += res.uniqueArtistsAt10;
    this.ildSum += res.intraListDiversity;
    this.pairCorrect += res.pairCorrect;
    this.pairTotal += res.pairTotal;
    this.latencySum += latencyMs;
    for (const ck of res.top10Canonicals) this.uniqueTracks.add(ck);
  }

  public summarize(): IRankingModelSummary {
    const n = this.ndcgList.length;
    const mean = (s: number, d = n) => (d > 0 ? roundNum(s / d, 4) : 0);
    return {
      model: this.model,
      evaluatedSessions: n,
      ndcgAt10: mean(this.ndcgList.reduce((a, b) => a + b, 0)),
      mrr: mean(this.mrrSum),
      hitRateAt5: mean(this.hit5Sum),
      hitRateAt10: mean(this.hit10Sum),
      intentionalNdcgAt10: mean(this.intNdcgSum, this.intNdcgCount),
      intentionalPairwiseAgreement: mean(this.pairCorrect, this.pairTotal),
      intentionalPairsEvaluated: this.pairTotal,
      rediscoveryHitRateAt10: mean(this.rediscSum, this.rediscCount),
      rediscoverySessions: this.rediscCount,
      avgUniqueArtistsAt10: mean(this.uniqArtSum),
      avgIntraListDiversity: mean(this.ildSum),
      uniqueRecommendedTracks: this.uniqueTracks.size,
      avgQueryLatencyMs: mean(this.latencySum),
    };
  }
}

function rankByGbdtModel(
  profile: IEngineProfileV3,
  sequenceIndex: SessionSequenceIndex | undefined,
  gbdt: IGbdtModelArtifact,
  candidates: IMusicCandidate[],
  recentPlays: IMusicSessionEvent[],
  nowMs: number,
  timeZone: string,
  featureMask?: Uint8Array,
): IRankedScoredItem[] {
  const qCtx = prepareMusicQueryContext(profile, recentPlays, nowMs, timeZone, sequenceIndex);
  const scored: IRankedScoredItem[] = [];
  for (const c of candidates) {
    const ck = buildCanonicalTrackKey(c.title, c.artist);
    const ak = splitArtistCredits(c.artist, c.artists)[0] ?? '';
    const vec = extractMusicFeatureVector(profile, qCtx, c, sequenceIndex, featureMask);
    const score = scoreGbdt(gbdt, vec);
    scored.push({ canonicalKey: ck, artistKey: ak, score });
  }
  scored.sort((a, b) => b.score - a.score || a.canonicalKey.localeCompare(b.canonicalKey));
  return scored;
}

function rankBySequenceOnly(
  profile: IEngineProfileV3,
  sequenceIndex: SessionSequenceIndex,
  candidates: IMusicCandidate[],
  recentPlays: IMusicSessionEvent[],
  nowMs: number,
): IRankedScoredItem[] {
  const seqCtx = sequenceIndex.prepareSessionContext(recentPlays, nowMs);
  const scored: IRankedScoredItem[] = [];
  for (const c of candidates) {
    const ck = buildCanonicalTrackKey(c.title, c.artist);
    const ak = splitArtistCredits(c.artist, c.artists)[0] ?? '';
    const s = sequenceIndex.scoreCandidate(ck, ak, seqCtx);
    const tp = profile.music.tracks[c.uri];
    const prior = tp ? Math.log1p(tp.acceptedCount) / Math.log1p(50) : 0;
    const score = 0.72 * s.combinedSequenceScore + 0.18 * prior + 0.1 * s.trackIntentionalRatio - 0.15 * s.trackExplicitSkipRate;
    scored.push({ canonicalKey: ck, artistKey: ak, score });
  }
  scored.sort((a, b) => b.score - a.score || a.canonicalKey.localeCompare(b.canonicalKey));
  return scored;
}

function rankBySimpleBaseline(
  kind: 'popularity' | 'recency',
  profile: IEngineProfileV3,
  candidates: IMusicCandidate[],
): IRankedScoredItem[] {
  const scored: IRankedScoredItem[] = candidates.map((c) => {
    const ck = buildCanonicalTrackKey(c.title, c.artist);
    const ak = splitArtistCredits(c.artist, c.artists)[0] ?? '';
    const canonicalUri = profile.music.canonicalToUri[ck];
    const tp = profile.music.tracks[c.uri] ?? (canonicalUri ? profile.music.tracks[canonicalUri] : undefined);
    const score = !tp
      ? 0
      : kind === 'popularity'
        ? tp.acceptedCount
        : tp.horizons.shortWeight * 10 + tp.lastPlayedMs / 1e13;
    return { canonicalKey: ck, artistKey: ak, score };
  });
  scored.sort((a, b) => b.score - a.score || a.canonicalKey.localeCompare(b.canonicalKey));
  return scored;
}

function evaluateSingleFold(
  foldName: string,
  trainMusic: IMusicInteraction[],
  evalMusic: IMusicInteraction[],
  trainPodcast: IPodcastInteraction[],
  evalPodcast: IPodcastInteraction[],
  splitMs: number,
  timeZone: string,
  options: {
    maxEvalSessions: number;
    maxTrainGbdtGroups: number;
    seed: number;
  },
): {
  foldResult: IRollingFoldResult;
  perSessionE2E: Record<string, number[]>;
  perSessionFixed: Record<string, number[]>;
  perQueryPod: Record<string, number[]>;
  failureCases: IFailureCaseReport[];
  trainedArtifacts: {
    compactProfile: IEngineProfileV3;
    compactProfileSerialized: string;
    seqArtifact: ISequenceModelArtifact;
    hybridGbdt: IGbdtModelArtifact;
  };
} {
  // 1. Train ALL models strictly on `trainMusic` & `trainPodcast` (<= splitMs)
  const verboseProfile = buildEngineProfileV3(trainMusic, trainPodcast, {
    asOfMs: splitMs,
    timeZone,
  });
  const compactRt = roundTripCompactProfileV3(verboseProfile);
  const compactProfile = compactRt.profile;
  const catalog = buildAsOfCatalogIndex(compactProfile);

  const seqArtifact = trainSessionSequenceModel(trainMusic, { asOfMs: splitMs });
  const seqIndex = new SessionSequenceIndex(seqArtifact);

  const hybridGbdt = trainMusicGbdtChallenger(trainMusic, timeZone, {
    maxGroups: options.maxTrainGbdtGroups,
    seed: options.seed,
  });
  const gbdtNoSeqMask = buildFeatureMask(new Set<TMusicFeatureGroup>(['sequence']));
  const gbdtOnlyModel = trainMusicGbdtChallenger(trainMusic, timeZone, {
    disabledFeatureGroups: new Set<TMusicFeatureGroup>(['sequence']),
    maxGroups: options.maxTrainGbdtGroups,
    seed: options.seed + 7,
  });

  const realV1V2 = buildRealV1AndV2Rankers(trainMusic, splitMs, timeZone);
  const realV1 = realV1V2[0]!;
  const realV2 = realV1V2[1]!;
  const realV2Adapt = realV1V2[2]!;

  // 2. Build evaluation session cases
  const { cases, unseenTargetRate } = buildSessionEvalCases(
    foldName,
    evalMusic,
    compactProfile,
    options.maxEvalSessions,
  );

  // 3. Part A: Independent Retrieval Audit (NO target injection!)
  const retrievalStrategies: TRetrievalStrategyName[] = [
    'baseline_popularity',
    'baseline_recency_21d',
    'v3_static_pool',
    'v4_multichannel',
  ];
  const retrievalAudit: IRetrievalAuditRow[] = [];

  // Cache v3_static_pool and v4_multichannel top-200 per session for End-to-End evaluation
  const v3StaticPools: IMusicCandidate[][] = [];
  const v4MultiPools: IMusicCandidate[][] = [];
  const v3StaticHitRanks: Array<number | null> = [];
  const v4MultiHitRanks: Array<number | null> = [];

  for (const strat of retrievalStrategies) {
    let r20 = 0;
    let r50 = 0;
    let r100 = 0;
    let r200 = 0;
    let r500 = 0;
    let intHit200 = 0;
    let intTot = 0;
    let rediscHit200 = 0;
    let rediscTot = 0;
    let latSum = 0;
    const channelHits: Record<string, number> = {};

    for (let cIdx = 0; cIdx < cases.length; cIdx += 1) {
      const sc = cases[cIdx]!;
      const t0 = performance.now();
      const retrieved = retrieveMusicCandidates(strat, compactProfile, catalog, {
        recentPlays: sc.recentPlays,
        nowMs: sc.queryNowMs,
        timeZone,
        maxCandidates: 500,
        sequenceIndex: seqIndex,
        excludeCanonicals: sc.prefixCanonicals,
      });
      latSum += performance.now() - t0;

      if (strat === 'v3_static_pool') {
        v3StaticPools.push(retrieved.slice(0, 200).map((r) => r.candidate));
      } else if (strat === 'v4_multichannel') {
        v4MultiPools.push(retrieved.slice(0, 200).map((r) => r.candidate));
      }

      let bestRank: number | null = null;
      let hitInt = false;
      let hitRedisc = false;
      const hasInt = [...sc.positiveTargets.values()].some((v) => v.isIntentional);
      const hasRedisc = [...sc.positiveTargets.values()].some((v) => v.isRediscovery);
      if (hasInt) intTot += 1;
      if (hasRedisc) rediscTot += 1;

      for (let i = 0; i < retrieved.length; i += 1) {
        const item = retrieved[i]!;
        const hit = sc.positiveTargets.get(item.canonicalKey);
        if (hit) {
          if (bestRank === null) bestRank = i + 1;
          if (i < 200) {
            if (hit.isIntentional) hitInt = true;
            if (hit.isRediscovery) hitRedisc = true;
            for (const ch of item.channels) {
              channelHits[ch] = (channelHits[ch] ?? 0) + 1;
            }
          }
        }
      }

      if (strat === 'v3_static_pool') v3StaticHitRanks.push(bestRank);
      if (strat === 'v4_multichannel') v4MultiHitRanks.push(bestRank);

      if (bestRank !== null) {
        if (bestRank <= 20) r20 += 1;
        if (bestRank <= 50) r50 += 1;
        if (bestRank <= 100) r100 += 1;
        if (bestRank <= 200) r200 += 1;
        if (bestRank <= 500) r500 += 1;
      }
      if (hitInt) intHit200 += 1;
      if (hitRedisc) rediscHit200 += 1;
    }

    const n = Math.max(1, cases.length);
    const totalChHits = Object.values(channelHits).reduce((a, b) => a + b, 0);
    const channelHitShares: Record<string, number> = {};
    for (const [ch, cnt] of Object.entries(channelHits)) {
      channelHitShares[ch] = totalChHits > 0 ? roundNum(cnt / totalChHits, 4) : 0;
    }

    retrievalAudit.push({
      strategy: strat,
      evaluatedSessions: cases.length,
      recallAt20: roundNum(r20 / n, 4),
      recallAt50: roundNum(r50 / n, 4),
      recallAt100: roundNum(r100 / n, 4),
      recallAt200: roundNum(r200 / n, 4),
      recallAt500: roundNum(r500 / n, 4),
      intentionalRecallAt200: intTot > 0 ? roundNum(intHit200 / intTot, 4) : 0,
      rediscoveryRecallAt200: rediscTot > 0 ? roundNum(rediscHit200 / rediscTot, 4) : 0,
      avgLatencyMs: roundNum(latSum / n, 3),
      channelHitShares,
    });
  }

  // 4. Part B: End-to-End Retrieve -> Rank (ZERO target injection!)
  const e2eModels = [
    'Popularity Baseline',
    'Recency 21d Baseline',
    'Real V1',
    'Real V2',
    'Real V2 Adaptive',
    'V3 Compact (v3_static_pool)',
    'V3 Compact (v4_multichannel)',
    'V4 Sequence Model',
    'V4 GBDT (no sequence)',
    'V4 Hybrid (Sequence + GBDT)',
  ] as const;

  const e2eAcc: Record<string, ModelMetricAccumulator> = {};
  for (const m of e2eModels) e2eAcc[m] = new ModelMetricAccumulator(m);

  const failureCases: IFailureCaseReport[] = [];

  for (let i = 0; i < cases.length; i += 1) {
    const sc = cases[i]!;
    const v3Pool = deterministicShuffle(v3StaticPools[i]!, options.seed + i * 31);
    const v4Pool = deterministicShuffle(v4MultiPools[i]!, options.seed + i * 37);

    const runAndRecord = (name: string, fn: () => IRankedScoredItem[]): ReturnType<typeof evaluateRankedListForSession> => {
      const t0 = performance.now();
      const ranked = fn();
      const ms = performance.now() - t0;
      const res = evaluateRankedListForSession(ranked, sc);
      e2eAcc[name]!.record(res, ms);
      return res;
    };

    runAndRecord('Popularity Baseline', () => rankBySimpleBaseline('popularity', compactProfile, v4Pool));
    runAndRecord('Recency 21d Baseline', () => rankBySimpleBaseline('recency', compactProfile, v4Pool));
    runAndRecord('Real V1', () =>
      realV1
        .rank({ candidates: v4Pool, contextPlays: sc.recentPlays, nowMs: sc.queryNowMs, timeZone })
        .map((r) => ({ canonicalKey: r.canonicalKey, artistKey: r.artistKey, score: r.score })),
    );
    runAndRecord('Real V2', () =>
      realV2
        .rank({ candidates: v4Pool, contextPlays: sc.recentPlays, nowMs: sc.queryNowMs, timeZone })
        .map((r) => ({ canonicalKey: r.canonicalKey, artistKey: r.artistKey, score: r.score })),
    );
    runAndRecord('Real V2 Adaptive', () =>
      realV2Adapt
        .rank({ candidates: v4Pool, contextPlays: sc.recentPlays, nowMs: sc.queryNowMs, timeZone })
        .map((r) => ({ canonicalKey: r.canonicalKey, artistKey: r.artistKey, score: r.score })),
    );

    const v3StaticRes = runAndRecord('V3 Compact (v3_static_pool)', () =>
      rankMusicCandidates(compactProfile, {
        candidates: v3Pool,
        recentPlays: sc.recentPlays,
        nowMs: sc.queryNowMs,
        timeZone,
        limit: v3Pool.length,
      }).recommendations.map((r) => ({
        canonicalKey: r.canonicalKey,
        artistKey: splitArtistCredits(r.candidate.artist, r.candidate.artists)[0] ?? '',
        score: r.score,
      })),
    );

    runAndRecord('V3 Compact (v4_multichannel)', () =>
      rankMusicCandidates(compactProfile, {
        candidates: v4Pool,
        recentPlays: sc.recentPlays,
        nowMs: sc.queryNowMs,
        timeZone,
        limit: v4Pool.length,
      }).recommendations.map((r) => ({
        canonicalKey: r.canonicalKey,
        artistKey: splitArtistCredits(r.candidate.artist, r.candidate.artists)[0] ?? '',
        score: r.score,
      })),
    );

    runAndRecord('V4 Sequence Model', () =>
      rankBySequenceOnly(compactProfile, seqIndex, v4Pool, sc.recentPlays, sc.queryNowMs),
    );

    runAndRecord('V4 GBDT (no sequence)', () =>
      rankByGbdtModel(
        compactProfile,
        undefined,
        gbdtOnlyModel,
        v4Pool,
        sc.recentPlays,
        sc.queryNowMs,
        timeZone,
        gbdtNoSeqMask,
      ),
    );

    const v4HybridRes = runAndRecord('V4 Hybrid (Sequence + GBDT)', () =>
      rankByGbdtModel(
        compactProfile,
        seqIndex,
        hybridGbdt,
        v4Pool,
        sc.recentPlays,
        sc.queryNowMs,
        timeZone,
      ),
    );

    // Record concrete failure cases when V4 Hybrid misses top-10
    if (v4HybridRes.hitAt10 === 0 && failureCases.length < 15) {
      const firstTarget = [...sc.positiveTargets.entries()][0]!;
      const [tKey, tMeta] = firstTarget;
      const inCatalog = catalog.byCanonical.has(tKey);
      const v4RetRank = v4MultiHitRanks[i] ?? null;
      const v3RetRank = v3StaticHitRanks[i] ?? null;
      const diagnosis: IFailureCaseReport['diagnosis'] = !inCatalog
        ? 'cold_start_unseen_track'
        : v4RetRank === null || v4RetRank > 200
          ? 'retrieval_miss'
          : sc.explicitSkipCanonicals.size > 0 && v4HybridRes.pairTotal > 0 && v4HybridRes.pairCorrect < v4HybridRes.pairTotal
            ? 'explicit_skip_confusion'
            : v3StaticRes.bestTargetRank !== null && v3StaticRes.bestTargetRank <= 10
              ? 'long_term_prior_dominance'
              : 'session_shift_miss';

      failureCases.push({
        foldName,
        sessionIso: new Date(sc.queryNowMs).toISOString(),
        prefixArtists: sc.prefixArtists.slice(0, 3),
        missedTargetTitle: tMeta.cand.title,
        missedTargetArtist: tMeta.cand.artist,
        inAsOfCatalog: inCatalog,
        v3StaticRetrievalRank: v3RetRank,
        v4RetrievalRank: v4RetRank,
        v3Rank: v3StaticRes.bestTargetRank,
        v4HybridRank: v4HybridRes.bestTargetRank,
        diagnosis,
      });
    }
  }

  // 5. Part C: Fixed-Pool Identical-Candidates Ranking (fair apples-to-apples ranker test on 60 tracks)
  const fixedModels = [
    'Popularity Baseline',
    'Real V1',
    'Real V2',
    'V3 Compact',
    'V4 Sequence Model',
    'V4 GBDT (no sequence)',
    'V4 Hybrid (Sequence + GBDT)',
  ] as const;
  const fixedAcc: Record<string, ModelMetricAccumulator> = {};
  for (const m of fixedModels) fixedAcc[m] = new ModelMetricAccumulator(m);

  const rng = createDetRng(options.seed + 991);
  for (let i = 0; i < cases.length; i += 1) {
    const sc = cases[i]!;
    const poolMap = new Map<string, IMusicCandidate>();
    for (const [ck, t] of sc.positiveTargets) {
      if (catalog.byCanonical.has(ck)) poolMap.set(ck, t.cand);
    }
    if (poolMap.size === 0) continue; // Only evaluate ranker ordering on in-catalog items
    for (const sk of sc.explicitSkipCanonicals) {
      const c = catalog.byCanonical.get(sk);
      if (c && !poolMap.has(sk)) poolMap.set(sk, c);
    }
    const pop = catalog.popularityOrder;
    for (let tries = 0; tries < 240 && poolMap.size < 60 && pop.length > 0; tries += 1) {
      const pick = pop[Math.floor(rng() * Math.min(pop.length, 2500))]!;
      const ck = buildCanonicalTrackKey(pick.title, pick.artist);
      if (!ck || sc.prefixCanonicals.has(ck) || poolMap.has(ck)) continue;
      poolMap.set(ck, pick);
    }
    const fixedPool = deterministicShuffle([...poolMap.values()], options.seed + i * 53);

    const runFixed = (name: string, fn: () => IRankedScoredItem[]): void => {
      const t0 = performance.now();
      const ranked = fn();
      fixedAcc[name]!.record(evaluateRankedListForSession(ranked, sc), performance.now() - t0);
    };

    runFixed('Popularity Baseline', () => rankBySimpleBaseline('popularity', compactProfile, fixedPool));
    runFixed('Real V1', () =>
      realV1
        .rank({ candidates: fixedPool, contextPlays: sc.recentPlays, nowMs: sc.queryNowMs, timeZone })
        .map((r) => ({ canonicalKey: r.canonicalKey, artistKey: r.artistKey, score: r.score })),
    );
    runFixed('Real V2', () =>
      realV2
        .rank({ candidates: fixedPool, contextPlays: sc.recentPlays, nowMs: sc.queryNowMs, timeZone })
        .map((r) => ({ canonicalKey: r.canonicalKey, artistKey: r.artistKey, score: r.score })),
    );
    runFixed('V3 Compact', () =>
      rankMusicCandidates(compactProfile, {
        candidates: fixedPool,
        recentPlays: sc.recentPlays,
        nowMs: sc.queryNowMs,
        timeZone,
        limit: fixedPool.length,
      }).recommendations.map((r) => ({
        canonicalKey: r.canonicalKey,
        artistKey: splitArtistCredits(r.candidate.artist, r.candidate.artists)[0] ?? '',
        score: r.score,
      })),
    );
    runFixed('V4 Sequence Model', () =>
      rankBySequenceOnly(compactProfile, seqIndex, fixedPool, sc.recentPlays, sc.queryNowMs),
    );
    runFixed('V4 GBDT (no sequence)', () =>
      rankByGbdtModel(
        compactProfile,
        undefined,
        gbdtOnlyModel,
        fixedPool,
        sc.recentPlays,
        sc.queryNowMs,
        timeZone,
        gbdtNoSeqMask,
      ),
    );
    runFixed('V4 Hybrid (Sequence + GBDT)', () =>
      rankByGbdtModel(
        compactProfile,
        seqIndex,
        hybridGbdt,
        fixedPool,
        sc.recentPlays,
        sc.queryNowMs,
        timeZone,
      ),
    );
  }

  // 6. Part E: Podcast Exact-Episode Challengers Evaluation
  const { ridge: podRidge, shallowGbdt: podGbdt } = trainPodcastEpisodeChallengers(
    trainPodcast,
    timeZone,
  );
  const maxD90 = getMaxDecayedShowHours90d(compactProfile);

  const podCatalog: IPodcastCandidate[] = Object.values(compactProfile.podcast.episodes).map((ep) => ({
    uri: ep.uri,
    title: ep.title,
    showName: ep.showName,
    durationMs: ep.durationMs,
    releaseDate: new Date(ep.firstPlayedMs).toISOString().slice(0, 10),
    fullyPlayed: ep.status === 'completed' ? true : false,
    resumePositionMs: ep.status === 'in_progress' ? ep.totalListenedMs : 0,
    source: 'asof_catalog',
  }));

  const podModelNames = [
    'Baseline decayed_show_hours_90d',
    'V3 Adaptive Podcast',
    'V4 Ridge Exact-Episode LTR',
    'V4 Shallow GBDT Exact-Episode',
  ] as const;

  const podStats: Record<
    string,
    {
      ndcgList: number[];
      h1: number;
      h3: number;
      h5: number;
      mrr: number;
      topic: number;
      dur: number;
      fresh: number;
      resHit1: number;
      resCount: number;
      novelAt5: number;
      lat: number;
    }
  > = {};
  for (const m of podModelNames) {
    podStats[m] = {
      ndcgList: [],
      h1: 0,
      h3: 0,
      h5: 0,
      mrr: 0,
      topic: 0,
      dur: 0,
      fresh: 0,
      resHit1: 0,
      resCount: 0,
      novelAt5: 0,
      lat: 0,
    };
  }

  const evalPodFiltered = evalPodcast.filter((e) => e.msPlayed >= 120_000);
  for (let pIdx = 0; pIdx < evalPodFiltered.length; pIdx += 1) {
    const ev = evalPodFiltered[pIdx]!;
    const hist = compactProfile.podcast.episodes[ev.uri];
    const isResumeQuery = Boolean(hist && hist.status === 'in_progress');

    const targetCand: IPodcastCandidate = {
      uri: ev.uri,
      title: ev.episodeTitle,
      showName: ev.showName,
      durationMs: ev.durationMs ?? hist?.durationMs ?? 2_400_000,
      ...(hist ? { releaseDate: new Date(hist.firstPlayedMs).toISOString().slice(0, 10) } : {}),
      fullyPlayed: false,
      resumePositionMs: isResumeQuery ? hist!.totalListenedMs : 0,
      source: 'eval_target',
    };

    const pool: IPodcastCandidate[] = [targetCand];
    const used = new Set<string>([targetCand.uri]);
    for (let j = 0; j < podCatalog.length && pool.length < 20; j += 1) {
      const dist = podCatalog[(pIdx * 11 + j) % podCatalog.length]!;
      if (used.has(dist.uri) || dist.fullyPlayed === true) continue;
      used.add(dist.uri);
      pool.push(dist);
    }
    if (pool.length < 3) continue;
    const shuffledPool = deterministicShuffle(pool, options.seed + pIdx * 71);

    const featByUri = new Map<string, ReturnType<typeof extractPodcastEpisodeFeatures>>();
    for (const c of shuffledPool) {
      featByUri.set(c.uri, extractPodcastEpisodeFeatures(compactProfile, c, ev.timestampMs, timeZone, maxD90));
    }

    const recordPod = (name: string, orderedUris: string[], latMs: number): void => {
      const st = podStats[name]!;
      const idx = orderedUris.indexOf(targetCand.uri);
      const rank = idx >= 0 ? idx + 1 : null;
      const ndcg5 = rank !== null && rank <= 5 ? 1 / Math.log2(rank + 1) : 0;
      st.ndcgList.push(ndcg5);
      if (rank === 1) st.h1 += 1;
      if (rank !== null && rank <= 3) st.h3 += 1;
      if (rank !== null && rank <= 5) st.h5 += 1;
      if (rank !== null) st.mrr += 1 / rank;
      if (isResumeQuery) {
        st.resCount += 1;
        if (rank === 1) st.resHit1 += 1;
      }
      const top1Meta = orderedUris[0] ? featByUri.get(orderedUris[0]!) : undefined;
      if (top1Meta) {
        st.topic += top1Meta.topicScore;
        st.dur += top1Meta.durationFit;
        st.fresh += top1Meta.freshness;
      }
      const top5 = orderedUris.slice(0, 5);
      const novelCount = top5.filter((u) => featByUri.get(u)?.isNovelShow).length;
      st.novelAt5 += top5.length > 0 ? novelCount / top5.length : 0;
      st.lat += latMs;
    };

    const t0 = performance.now();
    const r90 = rankPodcastCandidates(compactProfile, {
      candidates: shuffledPool,
      mode: 'auto',
      rankingStrategy: 'decayed_show_hours_90d',
      nowMs: ev.timestampMs,
      timeZone,
      maxPerShow: 20,
      limit: shuffledPool.length,
    });
    recordPod('Baseline decayed_show_hours_90d', r90.recommendations.map((r) => r.candidate.uri), performance.now() - t0);

    const t1 = performance.now();
    const rv3 = rankPodcastCandidates(compactProfile, {
      candidates: shuffledPool,
      mode: 'auto',
      rankingStrategy: 'v3_adaptive',
      nowMs: ev.timestampMs,
      timeZone,
      maxPerShow: 20,
      limit: shuffledPool.length,
    });
    recordPod('V3 Adaptive Podcast', rv3.recommendations.map((r) => r.candidate.uri), performance.now() - t1);

    const t2 = performance.now();
    const ridgeOrdered = [...shuffledPool]
      .map((c) => ({
        uri: c.uri,
        score: scorePodcastRidge(podRidge, featByUri.get(c.uri)!.features),
      }))
      .sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri))
      .map((x) => x.uri);
    recordPod('V4 Ridge Exact-Episode LTR', ridgeOrdered, performance.now() - t2);

    const t3 = performance.now();
    const gbdtOrdered = [...shuffledPool]
      .map((c) => ({
        uri: c.uri,
        score: scorePodcastGbdt(podGbdt, featByUri.get(c.uri)!.features),
      }))
      .sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri))
      .map((x) => x.uri);
    recordPod('V4 Shallow GBDT Exact-Episode', gbdtOrdered, performance.now() - t3);
  }

  const podcastExactEpisode: IPodcastExactEpisodeSummary[] = podModelNames.map((m) => {
    const st = podStats[m]!;
    const n = st.ndcgList.length;
    const mean = (x: number, d = n) => (d > 0 ? roundNum(x / d, 4) : 0);
    return {
      model: m,
      evaluatedQueries: n,
      smallSampleWarning: n < 50,
      episodeHitAt1: mean(st.h1),
      episodeHitAt3: mean(st.h3),
      episodeHitAt5: mean(st.h5),
      ndcgAt5: mean(st.ndcgList.reduce((a, b) => a + b, 0)),
      mrr: mean(st.mrr),
      avgTop1TopicScore: mean(st.topic),
      avgTop1DurationFit: mean(st.dur),
      avgTop1Freshness: mean(st.fresh),
      resumeHitAt1: mean(st.resHit1, st.resCount),
      resumeQueries: st.resCount,
      novelShowShareAt5: mean(st.novelAt5),
      avgQueryLatencyMs: mean(st.lat),
    };
  });

  const evalTimestamps = evalMusic.map((e) => e.timestampMs);
  const evalStartMs = evalTimestamps.length > 0 ? Math.min(...evalTimestamps) : splitMs;
  const evalEndMs = evalTimestamps.length > 0 ? Math.max(...evalTimestamps) : splitMs;

  const perSessionE2E: Record<string, number[]> = {};
  for (const m of e2eModels) perSessionE2E[m] = e2eAcc[m]!.ndcgList;

  const perSessionFixed: Record<string, number[]> = {};
  for (const m of fixedModels) perSessionFixed[m] = fixedAcc[m]!.ndcgList;

  const perQueryPod: Record<string, number[]> = {};
  for (const m of podModelNames) perQueryPod[m] = podStats[m]!.ndcgList;

  return {
    foldResult: {
      foldName,
      splitIso: new Date(splitMs).toISOString(),
      evalStartIso: new Date(evalStartMs).toISOString(),
      evalEndIso: new Date(evalEndMs).toISOString(),
      trainMusicCount: trainMusic.length,
      evalMusicCount: evalMusic.length,
      evalSessionsTotal: cases.length,
      coldStartUnseenTargetRate: roundNum(unseenTargetRate, 4),
      retrievalAudit,
      endToEndRanking: e2eModels.map((m) => e2eAcc[m]!.summarize()),
      fixedPoolRanking: fixedModels.map((m) => fixedAcc[m]!.summarize()),
      podcastExactEpisode,
      topLearnedFeatures: hybridGbdt.featureImportance.slice(0, 12),
    },
    perSessionE2E,
    perSessionFixed,
    perQueryPod,
    failureCases,
    trainedArtifacts: {
      compactProfile,
      compactProfileSerialized: compactRt.serialized,
      seqArtifact,
      hybridGbdt,
    },
  };
}

function aggregateRetrievalRows(folds: IRollingFoldResult[]): IRetrievalAuditRow[] {
  if (folds.length === 0) return [];
  const strategies = folds[0]!.retrievalAudit.map((r) => r.strategy);
  return strategies.map((strat) => {
    let tot = 0;
    let r20 = 0;
    let r50 = 0;
    let r100 = 0;
    let r200 = 0;
    let r500 = 0;
    let i200 = 0;
    let rd200 = 0;
    let lat = 0;
    const chAgg: Record<string, number> = {};

    for (const f of folds) {
      const row = f.retrievalAudit.find((x) => x.strategy === strat);
      if (!row || row.evaluatedSessions === 0) continue;
      const w = row.evaluatedSessions;
      tot += w;
      r20 += row.recallAt20 * w;
      r50 += row.recallAt50 * w;
      r100 += row.recallAt100 * w;
      r200 += row.recallAt200 * w;
      r500 += row.recallAt500 * w;
      i200 += row.intentionalRecallAt200 * w;
      rd200 += row.rediscoveryRecallAt200 * w;
      lat += row.avgLatencyMs * w;
      for (const [ch, sh] of Object.entries(row.channelHitShares)) {
        chAgg[ch] = (chAgg[ch] ?? 0) + sh * w;
      }
    }
    const d = Math.max(1, tot);
    const channelHitShares: Record<string, number> = {};
    for (const [ch, v] of Object.entries(chAgg)) channelHitShares[ch] = roundNum(v / d, 4);
    return {
      strategy: strat,
      evaluatedSessions: tot,
      recallAt20: roundNum(r20 / d, 4),
      recallAt50: roundNum(r50 / d, 4),
      recallAt100: roundNum(r100 / d, 4),
      recallAt200: roundNum(r200 / d, 4),
      recallAt500: roundNum(r500 / d, 4),
      intentionalRecallAt200: roundNum(i200 / d, 4),
      rediscoveryRecallAt200: roundNum(rd200 / d, 4),
      avgLatencyMs: roundNum(lat / d, 3),
      channelHitShares,
    };
  });
}

function aggregateRankingRows(
  folds: IRollingFoldResult[],
  selector: (f: IRollingFoldResult) => IRankingModelSummary[],
): IRankingModelSummary[] {
  if (folds.length === 0) return [];
  const models = selector(folds[0]!).map((r) => r.model);
  return models.map((model) => {
    let tot = 0;
    let ndcg = 0;
    let mrr = 0;
    let h5 = 0;
    let h10 = 0;
    let iNdcg = 0;
    let iPairCorrect = 0;
    let iPairTot = 0;
    let rdHit = 0;
    let rdTot = 0;
    let ua = 0;
    let ild = 0;
    let uniqMax = 0;
    let lat = 0;

    for (const f of folds) {
      const row = selector(f).find((x) => x.model === model);
      if (!row || row.evaluatedSessions === 0) continue;
      const w = row.evaluatedSessions;
      tot += w;
      ndcg += row.ndcgAt10 * w;
      mrr += row.mrr * w;
      h5 += row.hitRateAt5 * w;
      h10 += row.hitRateAt10 * w;
      iNdcg += row.intentionalNdcgAt10 * w;
      iPairCorrect += row.intentionalPairwiseAgreement * row.intentionalPairsEvaluated;
      iPairTot += row.intentionalPairsEvaluated;
      rdHit += row.rediscoveryHitRateAt10 * row.rediscoverySessions;
      rdTot += row.rediscoverySessions;
      ua += row.avgUniqueArtistsAt10 * w;
      ild += row.avgIntraListDiversity * w;
      uniqMax = Math.max(uniqMax, row.uniqueRecommendedTracks);
      lat += row.avgQueryLatencyMs * w;
    }
    const d = Math.max(1, tot);
    return {
      model,
      evaluatedSessions: tot,
      ndcgAt10: roundNum(ndcg / d, 4),
      mrr: roundNum(mrr / d, 4),
      hitRateAt5: roundNum(h5 / d, 4),
      hitRateAt10: roundNum(h10 / d, 4),
      intentionalNdcgAt10: roundNum(iNdcg / d, 4),
      intentionalPairwiseAgreement: iPairTot > 0 ? roundNum(iPairCorrect / iPairTot, 4) : 0,
      intentionalPairsEvaluated: iPairTot,
      rediscoveryHitRateAt10: rdTot > 0 ? roundNum(rdHit / rdTot, 4) : 0,
      rediscoverySessions: rdTot,
      avgUniqueArtistsAt10: roundNum(ua / d, 4),
      avgIntraListDiversity: roundNum(ild / d, 4),
      uniqueRecommendedTracks: uniqMax,
      avgQueryLatencyMs: roundNum(lat / d, 3),
    };
  });
}

function aggregatePodcastRows(folds: IRollingFoldResult[]): IPodcastExactEpisodeSummary[] {
  if (folds.length === 0) return [];
  const models = folds[0]!.podcastExactEpisode.map((r) => r.model);
  return models.map((model) => {
    let tot = 0;
    let h1 = 0;
    let h3 = 0;
    let h5 = 0;
    let ndcg5 = 0;
    let mrr = 0;
    let topic = 0;
    let dur = 0;
    let fresh = 0;
    let resHit = 0;
    let resTot = 0;
    let nov = 0;
    let lat = 0;

    for (const f of folds) {
      const row = f.podcastExactEpisode.find((x) => x.model === model);
      if (!row || row.evaluatedQueries === 0) continue;
      const w = row.evaluatedQueries;
      tot += w;
      h1 += row.episodeHitAt1 * w;
      h3 += row.episodeHitAt3 * w;
      h5 += row.episodeHitAt5 * w;
      ndcg5 += row.ndcgAt5 * w;
      mrr += row.mrr * w;
      topic += row.avgTop1TopicScore * w;
      dur += row.avgTop1DurationFit * w;
      fresh += row.avgTop1Freshness * w;
      resHit += row.resumeHitAt1 * row.resumeQueries;
      resTot += row.resumeQueries;
      nov += row.novelShowShareAt5 * w;
      lat += row.avgQueryLatencyMs * w;
    }
    const d = Math.max(1, tot);
    return {
      model,
      evaluatedQueries: tot,
      smallSampleWarning: tot < 50,
      episodeHitAt1: roundNum(h1 / d, 4),
      episodeHitAt3: roundNum(h3 / d, 4),
      episodeHitAt5: roundNum(h5 / d, 4),
      ndcgAt5: roundNum(ndcg5 / d, 4),
      mrr: roundNum(mrr / d, 4),
      avgTop1TopicScore: roundNum(topic / d, 4),
      avgTop1DurationFit: roundNum(dur / d, 4),
      avgTop1Freshness: roundNum(fresh / d, 4),
      resumeHitAt1: resTot > 0 ? roundNum(resHit / resTot, 4) : 0,
      resumeQueries: resTot,
      novelShowShareAt5: roundNum(nov / d, 4),
      avgQueryLatencyMs: roundNum(lat / d, 3),
    };
  });
}

/**
 * Runs a clean feature-group ablation study on the latest Archive rolling fold.
 */
function runFeatureAblationStudy(
  trainMusic: IMusicInteraction[],
  evalMusic: IMusicInteraction[],
  splitMs: number,
  timeZone: string,
  maxEvalSessions: number,
  maxTrainGroups: number,
): IAblationRow[] {
  const verboseProfile = buildEngineProfileV3(trainMusic, [], { asOfMs: splitMs, timeZone });
  const compactProfile = roundTripCompactProfileV3(verboseProfile).profile;
  const catalog = buildAsOfCatalogIndex(compactProfile);
  const seqArtifact = trainSessionSequenceModel(trainMusic, { asOfMs: splitMs });
  const seqIndex = new SessionSequenceIndex(seqArtifact);
  const { cases } = buildSessionEvalCases('ablation', evalMusic, compactProfile, maxEvalSessions);

  const pools = cases.map((sc) =>
    retrieveMusicCandidates('v4_multichannel', compactProfile, catalog, {
      recentPlays: sc.recentPlays,
      nowMs: sc.queryNowMs,
      timeZone,
      maxCandidates: 200,
      sequenceIndex: seqIndex,
      excludeCanonicals: sc.prefixCanonicals,
    }).map((r) => r.candidate),
  );

  const variants: Array<{ name: string; disabled?: TMusicFeatureGroup }> = [
    { name: 'Full V4 Hybrid (all 6 groups)' },
    { name: 'Ablation: -sequence', disabled: 'sequence' },
    { name: 'Ablation: -graph', disabled: 'graph' },
    { name: 'Ablation: -temporal', disabled: 'temporal' },
    { name: 'Ablation: -signal_taxonomy', disabled: 'signal_taxonomy' },
    { name: 'Ablation: -artist_momentum', disabled: 'artist_momentum' },
  ];

  // Build walk-forward training groups ONCE and apply exact featureMask per ablation variant (5x faster!)
  const { groups: sharedAblationGroups } = buildMusicLtrTrainingGroups(trainMusic, timeZone, {
    maxGroups: maxTrainGroups,
    seed: 7777,
  });

  const rows: IAblationRow[] = [];
  let fullNdcg = 0;

  for (const v of variants) {
    const disabledSet = v.disabled ? new Set<TMusicFeatureGroup>([v.disabled]) : undefined;
    const mask = buildFeatureMask(disabledSet);
    const gbdt = trainPairwiseGbdtLtr(sharedAblationGroups, MUSIC_FEATURE_NAMES, {
      numTrees: 45,
      maxDepth: 3,
      learningRate: 0.08,
      l2Lambda: 2.5,
      minChildHessian: 1.5,
      featureMask: mask,
    });
    const acc = new ModelMetricAccumulator(v.name);
    for (let i = 0; i < cases.length; i += 1) {
      const sc = cases[i]!;
      const t0 = performance.now();
      const ranked = rankByGbdtModel(
        compactProfile,
        v.disabled === 'sequence' ? undefined : seqIndex,
        gbdt,
        pools[i]!,
        sc.recentPlays,
        sc.queryNowMs,
        timeZone,
        mask,
      );
      acc.record(evaluateRankedListForSession(ranked, sc), performance.now() - t0);
    }
    const sum = acc.summarize();
    if (!v.disabled) fullNdcg = sum.ndcgAt10;
    rows.push({
      variant: v.name,
      disabledGroup: v.disabled ?? 'none',
      endToEndNdcgAt10: sum.ndcgAt10,
      deltaVsFullHybrid: roundNum(sum.ndcgAt10 - fullNdcg, 4),
      mrr: sum.mrr,
      intentionalPairwiseAgreement: sum.intentionalPairwiseAgreement,
    });
  }

  return rows;
}

/**
 * Measures actual compact artifact sizes, cold-start JSON parse+index init latency,
 * and warm query p50/p95 latency against the Cloudflare Worker 2 MiB budget.
 */
function measureModelPortability(
  compactProfile: IEngineProfileV3,
  compactProfileSerialized: string,
  seqArtifact: ISequenceModelArtifact,
  gbdtArtifact: IGbdtModelArtifact,
  timeZone: string,
): IPortabilityProfile {
  const v3Json = compactProfileSerialized;
  const seqJson = JSON.stringify(seqArtifact);
  const gbdtJson = JSON.stringify(gbdtArtifact);

  const v3Bytes = Buffer.byteLength(v3Json, 'utf8');
  const seqBytes = Buffer.byteLength(seqJson, 'utf8');
  const gbdtBytes = Buffer.byteLength(gbdtJson, 'utf8');
  const combinedV4Bytes = v3Bytes + seqBytes + gbdtBytes;
  const workerLimitBytes = 2 * 1024 * 1024;

  // Cold-start parse + runtime index construction (using compact serialized V3 payload + V4 artifacts)
  const tCold0 = performance.now();
  JSON.parse(v3Json);
  const parsedSeq = JSON.parse(seqJson) as ISequenceModelArtifact;
  const parsedGbdt = JSON.parse(gbdtJson) as IGbdtModelArtifact;
  const seqIndex = new SessionSequenceIndex(parsedSeq);
  const catalog = buildAsOfCatalogIndex(compactProfile);
  const coldStartParseInitMs = performance.now() - tCold0;

  // Warm query latency over 25 realistic end-to-end retrieve->rank queries
  const seedTracks = catalog.popularityOrder.slice(0, 30);
  const nowMs = compactProfile.asOfMs + 3_600_000;
  const latencies: number[] = [];

  for (let q = 0; q < 25; q += 1) {
    const seed = seedTracks[q % Math.max(1, seedTracks.length)];
    const recentPlays: IMusicSessionEvent[] = seed
      ? [{ uri: seed.uri, title: seed.title, artist: seed.artist, playedAtMs: nowMs - 180_000, signal: 1.0 }]
      : [];
    const t0 = performance.now();
    const cands = retrieveMusicCandidates('v4_multichannel', compactProfile, catalog, {
      recentPlays,
      nowMs,
      timeZone,
      maxCandidates: 200,
      sequenceIndex: seqIndex,
    }).map((r) => r.candidate);
    rankByGbdtModel(compactProfile, seqIndex, parsedGbdt, cands, recentPlays, nowMs, timeZone);
    latencies.push(performance.now() - t0);
  }
  latencies.sort((a, b) => a - b);

  return {
    v3CompactProfileBytes: v3Bytes,
    v4SequenceArtifactBytes: seqBytes,
    v4GbdtArtifactBytes: gbdtBytes,
    combinedV4Bytes,
    workerLimitBytes,
    withinWorkerLimit: combinedV4Bytes <= workerLimitBytes,
    coldStartParseInitMs: roundNum(coldStartParseInitMs, 3),
    warmQueryLatencyP50Ms: roundNum(percentile(latencies, 0.5), 3),
    warmQueryLatencyP95Ms: roundNum(percentile(latencies, 0.95), 3),
    edgePortableZeroNodeDeps: true,
  };
}

/**
 * Runs the complete chronological rolling-origin evaluation pipeline for V4 challengers.
 */
export function runV4RollingOriginEvaluation(
  music: IMusicInteraction[],
  podcast: IPodcastInteraction[],
  options?: {
    datasetKind?: 'real_snapshot' | 'synthetic_dry_run';
    timeZone?: string;
    numFolds?: number;
    maxEvalSessionsPerFold?: number;
    maxTrainGbdtGroups?: number;
    seed?: number;
  },
): IV4EvaluationReport {
  const datasetKind = options?.datasetKind ?? 'real_snapshot';
  const timeZone = options?.timeZone ?? 'Asia/Tehran';
  const numFolds = options?.numFolds ?? 3;
  const maxEvalSessions = options?.maxEvalSessionsPerFold ?? 80;
  const maxTrainGroups = options?.maxTrainGbdtGroups ?? 240;
  const seed = options?.seed ?? 20261227;

  // Separate Archive vs Retrospective December Observer vs Prospective (> 2026-12-31)
  const DEC_2026_END_MS = Date.parse('2026-12-31T23:59:59.999Z');
  const prospectiveMusic = music.filter((m) => m.timestampMs > DEC_2026_END_MS);

  const archiveMusic = music
    .filter((m) => m.source === 'archive' && m.timestampMs <= DEC_2026_END_MS)
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const archivePodcast = podcast
    .filter((p) => p.source === 'archive' && p.timestampMs <= DEC_2026_END_MS)
    .sort((a, b) => a.timestampMs - b.timestampMs);

  const observerMusic = music
    .filter((m) => m.source === 'observer' && m.timestampMs <= DEC_2026_END_MS)
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const observerPodcast = podcast
    .filter((p) => p.source === 'observer' && p.timestampMs <= DEC_2026_END_MS)
    .sort((a, b) => a.timestampMs - b.timestampMs);

  // Build expanding chronological rolling-origin folds over the last 40% of Archive
  const rollingFolds: IRollingFoldResult[] = [];
  const allE2EByModel: Record<string, number[]> = {};
  const allFixedByModel: Record<string, number[]> = {};
  const allPodByModel: Record<string, number[]> = {};
  const allFailureCases: IFailureCaseReport[] = [];

  let latestFoldArtifacts:
    | {
        compactProfile: IEngineProfileV3;
        compactProfileSerialized: string;
        seqArtifact: ISequenceModelArtifact;
        hybridGbdt: IGbdtModelArtifact;
      }
    | undefined;
  let lastArchiveTrain: IMusicInteraction[] = [];
  let lastArchiveEval: IMusicInteraction[] = [];
  let lastArchiveSplitMs = 0;

  const baseStartFrac = 0.6;
  const spanPerFold = (1 - baseStartFrac) / Math.max(1, numFolds);

  for (let f = 0; f < numFolds; f += 1) {
    const startIdx = Math.floor(archiveMusic.length * (baseStartFrac + f * spanPerFold));
    const endIdx =
      f === numFolds - 1
        ? archiveMusic.length
        : Math.floor(archiveMusic.length * (baseStartFrac + (f + 1) * spanPerFold));

    const trainM = archiveMusic.slice(0, startIdx);
    const evalM = archiveMusic.slice(startIdx, endIdx);
    if (trainM.length < 30 || evalM.length < 10) continue;

    const splitMs = trainM[trainM.length - 1]!.timestampMs;
    const evalEndMs = evalM[evalM.length - 1]!.timestampMs;
    const trainP = archivePodcast.filter((p) => p.timestampMs <= splitMs);
    const evalP = archivePodcast.filter((p) => p.timestampMs > splitMs && p.timestampMs <= evalEndMs);

    const out = evaluateSingleFold(
      `rolling_archive_fold_${f + 1}`,
      trainM,
      evalM,
      trainP,
      evalP,
      splitMs,
      timeZone,
      {
        maxEvalSessions,
        maxTrainGbdtGroups: maxTrainGroups,
        seed: seed + f * 101,
      },
    );

    rollingFolds.push(out.foldResult);
    for (const [m, arr] of Object.entries(out.perSessionE2E)) {
      allE2EByModel[m] = [...(allE2EByModel[m] ?? []), ...arr];
    }
    for (const [m, arr] of Object.entries(out.perSessionFixed)) {
      allFixedByModel[m] = [...(allFixedByModel[m] ?? []), ...arr];
    }
    for (const [m, arr] of Object.entries(out.perQueryPod)) {
      allPodByModel[m] = [...(allPodByModel[m] ?? []), ...arr];
    }
    allFailureCases.push(...out.failureCases);
    latestFoldArtifacts = out.trainedArtifacts;
    lastArchiveTrain = trainM;
    lastArchiveEval = evalM;
    lastArchiveSplitMs = splitMs;
  }

  // Separate retrospective December Observer diagnostic (explicitly NOT tuned on & NOT called "unseen")
  let retrospectiveObserverDiagnostic: IRollingFoldResult | null = null;
  if (observerMusic.length >= 10 && archiveMusic.length >= 30) {
    const splitMs = archiveMusic[archiveMusic.length - 1]!.timestampMs;
    const obsOut = evaluateSingleFold(
      'retrospective_observer_dec_2026_diagnostic',
      archiveMusic,
      observerMusic,
      archivePodcast,
      observerPodcast,
      splitMs,
      timeZone,
      {
        maxEvalSessions,
        maxTrainGbdtGroups: maxTrainGroups,
        seed: seed + 999,
      },
    );
    retrospectiveObserverDiagnostic = obsOut.foldResult;
  }

  const aggregateRetrieval = aggregateRetrievalRows(rollingFolds);
  const aggregateEndToEnd = aggregateRankingRows(rollingFolds, (f) => f.endToEndRanking);
  const aggregateFixedPool = aggregateRankingRows(rollingFolds, (f) => f.fixedPoolRanking);
  const aggregatePodcast = aggregatePodcastRows(rollingFolds);

  const statisticalTests = {
    endToEndSequenceVsV3Static: bootstrapPairedDelta(
      'V3 Compact (v3_static_pool)',
      'V4 Sequence Model',
      'End-to-End NDCG@10',
      allE2EByModel['V3 Compact (v3_static_pool)'] ?? [],
      allE2EByModel['V4 Sequence Model'] ?? [],
      1000,
      seed + 11,
    ),
    endToEndHybridVsV3Static: bootstrapPairedDelta(
      'V3 Compact (v3_static_pool)',
      'V4 Hybrid (Sequence + GBDT)',
      'End-to-End NDCG@10',
      allE2EByModel['V3 Compact (v3_static_pool)'] ?? [],
      allE2EByModel['V4 Hybrid (Sequence + GBDT)'] ?? [],
      1000,
      seed + 1,
    ),
    endToEndHybridVsV3WithV4Retrieval: bootstrapPairedDelta(
      'V3 Compact (v4_multichannel)',
      'V4 Hybrid (Sequence + GBDT)',
      'End-to-End NDCG@10 (same V4 retrieval)',
      allE2EByModel['V3 Compact (v4_multichannel)'] ?? [],
      allE2EByModel['V4 Hybrid (Sequence + GBDT)'] ?? [],
      1000,
      seed + 2,
    ),
    fixedPoolHybridVsV3: bootstrapPairedDelta(
      'V3 Compact',
      'V4 Hybrid (Sequence + GBDT)',
      'Fixed-Pool NDCG@10',
      allFixedByModel['V3 Compact'] ?? [],
      allFixedByModel['V4 Hybrid (Sequence + GBDT)'] ?? [],
      1000,
      seed + 3,
    ),
    podcastRidgeVs90d: bootstrapPairedDelta(
      'Baseline decayed_show_hours_90d',
      'V4 Ridge Exact-Episode LTR',
      'Exact-Episode NDCG@5',
      allPodByModel['Baseline decayed_show_hours_90d'] ?? [],
      allPodByModel['V4 Ridge Exact-Episode LTR'] ?? [],
      1000,
      seed + 4,
    ),
    podcastGbdtVs90d: bootstrapPairedDelta(
      'Baseline decayed_show_hours_90d',
      'V4 Shallow GBDT Exact-Episode',
      'Exact-Episode NDCG@5',
      allPodByModel['Baseline decayed_show_hours_90d'] ?? [],
      allPodByModel['V4 Shallow GBDT Exact-Episode'] ?? [],
      1000,
      seed + 5,
    ),
  };

  const ablations =
    lastArchiveTrain.length >= 30 && lastArchiveEval.length >= 10
      ? runFeatureAblationStudy(
          lastArchiveTrain,
          lastArchiveEval,
          lastArchiveSplitMs,
          timeZone,
          Math.min(50, maxEvalSessions),
          Math.min(160, maxTrainGroups),
        )
      : [];

  const portability = latestFoldArtifacts
    ? measureModelPortability(
        latestFoldArtifacts.compactProfile,
        latestFoldArtifacts.compactProfileSerialized,
        latestFoldArtifacts.seqArtifact,
        latestFoldArtifacts.hybridGbdt,
        timeZone,
      )
    : {
        v3CompactProfileBytes: 0,
        v4SequenceArtifactBytes: 0,
        v4GbdtArtifactBytes: 0,
        combinedV4Bytes: 0,
        workerLimitBytes: 2 * 1024 * 1024,
        withinWorkerLimit: true,
        coldStartParseInitMs: 0,
        warmQueryLatencyP50Ms: 0,
        warmQueryLatencyP95Ms: 0,
        edgePortableZeroNodeDeps: true as const,
      };

  // Strict automated promotion gate
  const reasons: string[] = [];
  let musicDecision: IPromotionDecision['musicDecision'] = 'retain_v3';
  let podcastDecision: IPromotionDecision['podcastDecision'] = 'retain_decayed_show_hours_90d';

  if (datasetKind !== 'real_snapshot') {
    reasons.push(
      'Synthetic dry-run dataset only: promotion to production is strictly blocked until evaluated on the real 350k+ listening snapshot.',
    );
  } else {
    const e2eTest = statisticalTests.endToEndHybridVsV3Static;
    const v3Row = aggregateEndToEnd.find((r) => r.model === 'V3 Compact (v3_static_pool)');
    const v4Row = aggregateEndToEnd.find((r) => r.model === 'V4 Hybrid (Sequence + GBDT)');
    const noPairRegression =
      !v3Row ||
      !v4Row ||
      v4Row.intentionalPairwiseAgreement >= v3Row.intentionalPairwiseAgreement - 0.01;

    if (
      e2eTest.sampleSize >= 50 &&
      e2eTest.ci95Low > 0 &&
      e2eTest.twoSidedPValue < 0.05 &&
      noPairRegression &&
      portability.withinWorkerLimit &&
      portability.warmQueryLatencyP95Ms <= 25
    ) {
      musicDecision = 'promote_challenger';
      reasons.push(
        `V4 Hybrid beat V3 Compact End-to-End NDCG@10 by +${e2eTest.meanDelta} (95% CI [${e2eTest.ci95Low}, ${e2eTest.ci95High}], p=${e2eTest.twoSidedPValue}) within Worker size & latency budgets.`,
      );
    } else {
      reasons.push(
        `Retaining V3 music engine: End-to-End delta=${e2eTest.meanDelta} (95% CI [${e2eTest.ci95Low}, ${e2eTest.ci95High}], p=${e2eTest.twoSidedPValue}, withinWorkerLimit=${portability.withinWorkerLimit}).`,
      );
    }

    const podTest = statisticalTests.podcastRidgeVs90d;
    if (podTest.sampleSize >= 50 && podTest.ci95Low > 0 && podTest.twoSidedPValue < 0.05) {
      podcastDecision = 'promote_challenger';
      reasons.push(
        `V4 Podcast Ridge LTR beat decayed_show_hours_90d by +${podTest.meanDelta} (95% CI [${podTest.ci95Low}, ${podTest.ci95High}], p=${podTest.twoSidedPValue}).`,
      );
    } else {
      reasons.push(
        `Retaining decayed_show_hours_90d podcast baseline: n=${podTest.sampleSize}, delta=${podTest.meanDelta}, 95% CI [${podTest.ci95Low}, ${podTest.ci95High}] (small-sample safeguard active when n < 50).`,
      );
    }
  }

  return {
    generatedAtIso: new Date().toISOString(),
    datasetKind,
    timeZone,
    evaluationIntegrityNote:
      'Rolling-origin folds train all features, sequence graphs, and GBDT trees strictly <= fold cutoff. Independent Retrieval and End-to-End Retrieve->Rank NEVER inject ground-truth targets. December 2026 Observer is isolated as a previously-inspected retrospective diagnostic and is NEVER called unseen; genuinely new sessions after 2026-12-31 are reserved for prospective evaluation.',
    prospectiveSessionCount: prospectiveMusic.length,
    rollingFolds,
    aggregateRetrieval,
    aggregateEndToEnd,
    aggregateFixedPool,
    aggregatePodcast,
    statisticalTests,
    retrospectiveObserverDiagnostic,
    ablations,
    failureCases: allFailureCases.slice(0, 12),
    portability,
    promotionDecision: {
      musicDecision,
      podcastDecision,
      datasetKind,
      reasons,
    },
  };
}
