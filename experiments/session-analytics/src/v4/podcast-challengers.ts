// Portable Podcast Exact-Episode Challengers & Feature Extractor.
// Optimizes EXACT EPISODE selection across topic relevance, completion posterior,
// freshness, duration fit, multi-session live-verified resumption, and discovery.
//
// CRITICAL SAFEGUARDS:
// - Retains `decayed_show_hours_90d` as the default production baseline unless a challenger
//   demonstrably beats it with statistical support.
// - Explicitly warns on small podcast samples (< 50 evaluated queries) and applies strong
//   L2 regularization (low degrees of freedom) to avoid overfitting.
// - Strictly respects Spotify-authoritative `resume_point` via `resolveEpisodeProgress`.

import {
  clampNumber,
  computeCircadianLift,
  getLocalTimeParts,
  normalizeShowKey,
  roundNum,
  tokenizeBilingual,
} from '../../../../src/recommendation/v3/normalize.js';
import { resolveEpisodeProgress } from '../../../../src/recommendation/v3/podcast-ranker.js';
import { buildEngineProfileV3 } from '../../../../src/recommendation/v3/profile-io.js';
import type {
  IEngineProfileV3,
  IPodcastCandidate,
  IPodcastInteraction,
} from '../../../../src/recommendation/v3/types.js';
import {
  scoreGbdt,
  trainPairwiseGbdtLtr,
  type IGbdtModelArtifact,
  type ILtrTrainingGroup,
} from './gbdt-ltr.js';

export const PODCAST_EPISODE_FEATURE_NAMES = [
  'show_decayed_hours_90d_norm',
  'show_total_hours_log',
  'show_momentum_log',
  'show_completion_posterior',
  'show_abandon_rate',
  'episode_topic_match',
  'episode_duration_fit',
  'episode_freshness',
  'episode_live_resume_utility',
  'episode_circadian_lift',
  'episode_is_unheard_or_fresh',
  'is_novel_show_discovery',
] as const;

export interface IRidgeEpisodeModelArtifact {
  schemaVersion: 1;
  algorithm: 'v4-podcast-ridge-ltr';
  featureNames: string[];
  weights: number[];
  l2Lambda: number;
  trainedGroups: number;
  smallSampleWarning: boolean;
}

function parseReleaseMs(releaseDate?: string): number | null {
  if (!releaseDate) return null;
  const t = releaseDate.trim();
  if (!t) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00Z` : t;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function computeTopicScore(candidate: IPodcastCandidate, profile: IEngineProfileV3): number {
  const tokens = [
    ...tokenizeBilingual(`${candidate.showName} ${candidate.title}`),
    ...tokenizeBilingual((candidate.description ?? '').slice(0, 400)),
  ];
  if (tokens.length === 0) return 0;
  let sum = 0;
  for (const tok of tokens) {
    const vocab = profile.podcast.topicVocabulary[tok];
    if (vocab) sum += vocab.weight * Math.min(2.5, vocab.idf);
  }
  return clampNumber(Math.tanh((sum / Math.sqrt(tokens.length)) * 0.45), 0, 1);
}

/**
 * Extracts exact-episode features for a podcast candidate strictly respecting
 * Spotify-authoritative `resume_point` status via `resolveEpisodeProgress`.
 */
export function extractPodcastEpisodeFeatures(
  profile: IEngineProfileV3,
  candidate: IPodcastCandidate,
  nowMs: number,
  timeZone: string,
  maxDecayed90d: number,
): {
  features: Float64Array;
  verifiedResume: boolean;
  isCompletedOrLikely: boolean;
  topicScore: number;
  durationFit: number;
  freshness: number;
  isNovelShow: boolean;
} {
  const podcast = profile.podcast;
  const local = getLocalTimeParts(nowMs, timeZone);
  const showKey = normalizeShowKey(candidate.showName);
  const showProf = showKey ? podcast.shows[showKey] : undefined;
  const histEp = podcast.episodes[candidate.uri];

  const progress = resolveEpisodeProgress(candidate, histEp);
  const isCompletedOrLikely =
    progress.status === 'completed' || progress.status === 'likely_completed';

  const d90 = showProf?.decayedHours90d ?? 0;
  const showDecayedNorm = clampNumber(
    Math.log1p(Math.max(0, d90)) / Math.log1p(Math.max(1, maxDecayed90d)),
    0,
    1,
  );
  const showTotalLog = showProf ? clampNumber(Math.log1p(showProf.totalHours) / Math.log1p(60), 0, 1) : 0;
  const showMomentumLog = showProf
    ? clampNumber(Math.log2(Math.max(0.2, showProf.momentumRatio)) / 2.2, -0.5, 1)
    : 0;
  const showCompPost = showProf ? showProf.alpha / Math.max(1e-6, showProf.alpha + showProf.beta) : 0.5;
  const showAbandonRate =
    showProf && showProf.episodeCount >= 2
      ? clampNumber(showProf.abandonedEpisodes / showProf.episodeCount, 0, 1)
      : 0;

  const topicScore = computeTopicScore(candidate, profile);

  const targetMin = podcast.typicalSessionMinutes || 35;
  const remMin =
    progress.remainingMinutes ??
    (candidate.durationMs && candidate.durationMs > 0 ? candidate.durationMs / 60_000 : null);
  let durationFit = 0.5;
  if (remMin !== null && remMin > 0) {
    const diff = remMin - targetMin;
    const sigma = diff > 0 ? Math.max(14, targetMin * 0.5) : Math.max(18, targetMin * 0.75);
    durationFit = clampNumber(Math.exp(-(diff * diff) / (2 * sigma * sigma)), 0, 1);
  }

  const releaseMs = parseReleaseMs(candidate.releaseDate);
  let freshness = 0.4;
  if (releaseMs !== null) {
    const ageDays = Math.max(0, (nowMs - releaseMs) / 86_400_000);
    freshness = clampNumber(Math.pow(0.5, ageDays / 45), 0.05, 1);
  }

  // Strictly live-verified resume utility ONLY (never fabricated from unverified history!)
  let liveResumeUtility = 0;
  const verifiedResume = progress.verifiedWithSpotify && progress.status === 'in_progress';
  if (verifiedResume) {
    const ratio = (progress.completionPercent ?? 35) / 100;
    liveResumeUtility = clampNumber(
      ratio < 0.12 ? 0.55 + (ratio / 0.12) * 0.45 : 1.0 - Math.max(0, ratio - 0.8) * 1.5,
      0.25,
      1.0,
    );
  }

  const circadian = computeCircadianLift(
    showProf?.hourlyProfile,
    podcast.globalHourlyProfile,
    local.hour,
    showProf?.sessionCount ?? 0,
    4,
  );

  const isUnheardOrFresh = progress.status === 'unheard' || progress.status === 'unknown' ? 1 : 0;
  const isNovelShow = !showProf || showProf.episodeCount <= 1;

  const f = new Float64Array(PODCAST_EPISODE_FEATURE_NAMES.length);
  f[0] = showDecayedNorm;
  f[1] = showTotalLog;
  f[2] = showMomentumLog;
  f[3] = showCompPost;
  f[4] = showAbandonRate;
  f[5] = topicScore;
  f[6] = durationFit;
  f[7] = freshness;
  f[8] = liveResumeUtility;
  f[9] = circadian;
  f[10] = isUnheardOrFresh;
  f[11] = isNovelShow ? 1 : 0;

  return {
    features: f,
    verifiedResume,
    isCompletedOrLikely,
    topicScore,
    durationFit,
    freshness,
    isNovelShow,
  };
}

/**
 * Computes max 90-day decayed hours across a podcast profile for monotone normalization.
 */
export function getMaxDecayedShowHours90d(profile: IEngineProfileV3): number {
  let max = 1;
  for (const s of Object.values(profile.podcast.shows)) {
    const v = s.decayedHours90d ?? 0;
    if (v > max) max = v;
  }
  return max;
}

/**
 * Trains a strongly L2-regularized pairwise logistic linear model (low DOF)
 * specifically suited for small podcast sample sizes.
 */
export function trainPodcastRidgeLtr(
  groups: ILtrTrainingGroup[],
  options?: { l2Lambda?: number; epochs?: number; lr?: number },
): IRidgeEpisodeModelArtifact {
  const dim = PODCAST_EPISODE_FEATURE_NAMES.length;
  const l2Lambda = options?.l2Lambda ?? 6.0;
  const epochs = options?.epochs ?? 90;
  const lr = options?.lr ?? 0.06;

  // Initialize near the proven decayed_show_hours_90d + live resume prior
  const w = new Float64Array(dim);
  w[0] = 0.85; // show_decayed_hours_90d_norm
  w[5] = 0.15; // episode_topic_match
  w[6] = 0.12; // episode_duration_fit
  w[7] = 0.10; // episode_freshness
  w[8] = 0.45; // episode_live_resume_utility
  w[4] = -0.2; // show_abandon_rate

  const prior = Float64Array.from(w);

  if (groups.length > 0) {
    for (let ep = 0; ep < epochs; ep += 1) {
      const grad = new Float64Array(dim);
      let pairCount = 0;

      for (const g of groups) {
        const scores = g.items.map((it) => {
          let s = 0;
          for (let d = 0; d < dim; d += 1) s += w[d]! * (it.features[d] ?? 0);
          return s;
        });

        for (let i = 0; i < g.items.length; i += 1) {
          if (g.items[i]!.relevance <= 0) continue;
          for (let j = 0; j < g.items.length; j += 1) {
            if (g.items[i]!.relevance <= g.items[j]!.relevance) continue;
            const diff = Math.max(-18, Math.min(18, scores[i]! - scores[j]!));
            const pWrong = 1 / (1 + Math.exp(diff));
            const pw = g.items[i]!.weight * g.items[j]!.weight;
            for (let d = 0; d < dim; d += 1) {
              const df = (g.items[i]!.features[d] ?? 0) - (g.items[j]!.features[d] ?? 0);
              grad[d] = grad[d]! - pw * pWrong * df;
            }
            pairCount += 1;
          }
        }
      }

      const norm = Math.max(1, pairCount);
      for (let d = 0; d < dim; d += 1) {
        // L2 shrinkage toward the strong prior so small podcast datasets never overfit
        const gReg = grad[d]! / norm + (l2Lambda / Math.max(10, groups.length)) * (w[d]! - prior[d]!);
        w[d] = clampNumber(w[d]! - lr * gReg, -2.5, 2.5);
      }
    }
  }

  return {
    schemaVersion: 1,
    algorithm: 'v4-podcast-ridge-ltr',
    featureNames: [...PODCAST_EPISODE_FEATURE_NAMES],
    weights: Array.from(w, (v) => roundNum(v, 5)),
    l2Lambda,
    trainedGroups: groups.length,
    smallSampleWarning: groups.length < 50,
  };
}

export function scorePodcastRidge(artifact: IRidgeEpisodeModelArtifact, features: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < artifact.weights.length; i += 1) {
    sum += (artifact.weights[i] ?? 0) * (features[i] ?? 0);
  }
  return sum;
}

/**
 * Builds leak-free internal walk-forward exact-episode training groups from `trainPodcast`
 * and trains both the low-DOF Ridge challenger and a strongly regularized depth-2 GBDT challenger.
 */
export function trainPodcastEpisodeChallengers(
  trainPodcast: IPodcastInteraction[],
  timeZone: string,
): {
  ridge: IRidgeEpisodeModelArtifact;
  shallowGbdt: IGbdtModelArtifact;
  trainingGroupsCount: number;
} {
  const sorted = [...trainPodcast].sort((a, b) => a.timestampMs - b.timestampMs);
  if (sorted.length < 12) {
    return {
      ridge: trainPodcastRidgeLtr([]),
      shallowGbdt: trainPairwiseGbdtLtr([], PODCAST_EPISODE_FEATURE_NAMES, {
        numTrees: 12,
        maxDepth: 2,
        l2Lambda: 6.0,
      }),
      trainingGroupsCount: 0,
    };
  }

  const splitIdx = Math.max(8, Math.floor(sorted.length * 0.65));
  const priorPod = sorted.slice(0, splitIdx);
  const labelPod = sorted.slice(splitIdx);
  const cutoffMs = priorPod[priorPod.length - 1]!.timestampMs;

  const priorProfile = buildEngineProfileV3([], priorPod, {
    asOfMs: cutoffMs,
    timeZone,
  });
  const maxD90 = getMaxDecayedShowHours90d(priorProfile);

  // Build as-of-time candidate catalog from priorProfile episodes (equal real metadata)
  const catalogEps: IPodcastCandidate[] = Object.values(priorProfile.podcast.episodes).map((ep) => ({
    uri: ep.uri,
    title: ep.title,
    showName: ep.showName,
    durationMs: ep.durationMs,
    releaseDate: new Date(ep.firstPlayedMs).toISOString().slice(0, 10),
    fullyPlayed: ep.status === 'completed' ? true : false,
    resumePositionMs: ep.status === 'in_progress' ? ep.totalListenedMs : 0,
    source: 'train_asof_catalog',
  }));

  const groups: ILtrTrainingGroup[] = [];
  for (let i = 0; i < labelPod.length; i += 1) {
    const ev = labelPod[i]!;
    if (ev.msPlayed < 120_000) continue; // Meaningful podcast listen (>= 2 min)

    const hist = priorProfile.podcast.episodes[ev.uri];
    const targetCand: IPodcastCandidate = {
      uri: ev.uri,
      title: ev.episodeTitle,
      showName: ev.showName,
      durationMs: ev.durationMs ?? hist?.durationMs ?? 2_400_000,
      ...(hist ? { releaseDate: new Date(hist.firstPlayedMs).toISOString().slice(0, 10) } : {}),
      fullyPlayed: false,
      resumePositionMs: hist && hist.status === 'in_progress' ? hist.totalListenedMs : 0,
      source: 'train_target',
    };

    const items = [
      {
        features: extractPodcastEpisodeFeatures(priorProfile, targetCand, ev.timestampMs, timeZone, maxD90)
          .features,
        relevance: ev.msPlayed >= 900_000 ? 2 : 1,
        weight: 1.0,
        isExplicitNegative: false,
      },
    ];

    // Add up to 15 as-of distractor episodes (same-show & other-show mix)
    let added = 0;
    for (let j = 0; j < catalogEps.length && added < 15; j += 1) {
      const dist = catalogEps[(i * 7 + j) % catalogEps.length]!;
      if (dist.uri === targetCand.uri || dist.fullyPlayed === true) continue;
      items.push({
        features: extractPodcastEpisodeFeatures(priorProfile, dist, ev.timestampMs, timeZone, maxD90)
          .features,
        relevance: 0,
        weight: 0.35,
        isExplicitNegative: false,
      });
      added += 1;
    }

    if (items.length >= 3) {
      groups.push({
        groupId: `pod_${i}_${ev.timestampMs}`,
        timestampMs: ev.timestampMs,
        items,
      });
    }
  }

  const ridge = trainPodcastRidgeLtr(groups, { l2Lambda: 6.0 });
  const shallowGbdt = trainPairwiseGbdtLtr(groups, PODCAST_EPISODE_FEATURE_NAMES, {
    numTrees: 18,
    maxDepth: 2,
    learningRate: 0.06,
    l2Lambda: 6.0,
    minChildHessian: 2.0,
  });

  return {
    ridge,
    shallowGbdt,
    trainingGroupsCount: groups.length,
  };
}

export { scoreGbdt as scorePodcastGbdt };
