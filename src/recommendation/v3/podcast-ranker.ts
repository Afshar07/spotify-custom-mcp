// Portable V3 Adaptive Podcast Ranker.
// Combines multi-horizon show loyalty, binge momentum, show-graph diffusion,
// bilingual (Persian + English) BM25 + learned-interest topic matching, live + historical
// resume continuity, smooth duration-budget fit, circadian fit, freshness vs evergreen
// balance, Bayesian UCB exploration, and MMR show diversity re-ranking.

import {
  buildCanonicalEpisodeKey,
  clampNumber,
  computeCircadianLift,
  getLocalTimeParts,
  normalizeShowKey,
  roundNum,
  tokenizeBilingual,
} from './normalize.js';
import type {
  IEngineProfileV3,
  IPodcastCandidate,
  IPodcastEpisodeState,
  IPodcastProfile,
  IPodcastRecommendationRequest,
  IPodcastRecommendationResult,
  IPodcastScoreBreakdown,
  IPodcastShowProfile,
  IRankedPodcastItem,
  TPodcastEpisodeStatus,
  TPodcastProgressSource,
  TPodcastRecommendationBucket,
  TPodcastRecommendationMode,
} from './types.js';

interface IPodcastModeWeights {
  showLoyalty: number;
  showMomentum: number;
  showGraphDiffusion: number;
  topicMatch: number;
  resumeUtility: number;
  durationFit: number;
  circadianLift: number;
  freshnessFit: number;
  explorationBonus: number;
  abandonmentPenalty: number;
  defaultMaxPerShow: number;
  diversityLambda: number;
}

const PODCAST_MODE_WEIGHTS: Record<TPodcastRecommendationMode, IPodcastModeWeights> = {
  auto: {
    showLoyalty: 0.25,
    showMomentum: 0.14,
    showGraphDiffusion: 0.10,
    topicMatch: 0.20,
    resumeUtility: 0.16,
    durationFit: 0.10,
    circadianLift: 0.08,
    freshnessFit: 0.09,
    explorationBonus: 0.07,
    abandonmentPenalty: 0.28,
    defaultMaxPerShow: 2,
    diversityLambda: 0.76,
  },
  resume: {
    showLoyalty: 0.16,
    showMomentum: 0.10,
    showGraphDiffusion: 0.04,
    topicMatch: 0.08,
    resumeUtility: 0.52,
    durationFit: 0.10,
    circadianLift: 0.05,
    freshnessFit: 0.03,
    explorationBonus: 0.01,
    abandonmentPenalty: 0.25,
    defaultMaxPerShow: 2,
    diversityLambda: 0.82,
  },
  fresh: {
    showLoyalty: 0.24,
    showMomentum: 0.18,
    showGraphDiffusion: 0.08,
    topicMatch: 0.14,
    resumeUtility: 0.05,
    durationFit: 0.08,
    circadianLift: 0.07,
    freshnessFit: 0.28,
    explorationBonus: 0.05,
    abandonmentPenalty: 0.28,
    defaultMaxPerShow: 2,
    diversityLambda: 0.74,
  },
  discovery: {
    showLoyalty: 0.06,
    showMomentum: 0.10,
    showGraphDiffusion: 0.22,
    topicMatch: 0.32,
    resumeUtility: 0.02,
    durationFit: 0.08,
    circadianLift: 0.06,
    freshnessFit: 0.10,
    explorationBonus: 0.28,
    abandonmentPenalty: 0.24,
    defaultMaxPerShow: 1,
    diversityLambda: 0.66,
  },
  commute: {
    showLoyalty: 0.22,
    showMomentum: 0.12,
    showGraphDiffusion: 0.08,
    topicMatch: 0.14,
    resumeUtility: 0.18,
    durationFit: 0.30,
    circadianLift: 0.12,
    freshnessFit: 0.08,
    explorationBonus: 0.04,
    abandonmentPenalty: 0.28,
    defaultMaxPerShow: 2,
    diversityLambda: 0.75,
  },
};

function parseReleaseDateMs(
  releaseDate: string | undefined,
  precision?: 'day' | 'month' | 'year',
): number | null {
  if (!releaseDate) return null;
  const trimmed = releaseDate.trim();
  if (!trimmed) return null;

  const effectivePrecision =
    precision ??
    (/^\d{4}$/.test(trimmed)
      ? 'year'
      : /^\d{4}-\d{2}$/.test(trimmed)
        ? 'month'
        : 'day');

  // Support YYYY, YYYY-MM, YYYY-MM-DD, or full ISO strings.
  // For month/year precision, anchor to the end of that month/year so we don't falsely reject
  // an episode released inside the window when Spotify only supplies month precision.
  let normalized: string;
  if (effectivePrecision === 'year' || /^\d{4}$/.test(trimmed)) {
    normalized = `${trimmed.slice(0, 4)}-12-31T23:59:59Z`;
  } else if (effectivePrecision === 'month' || /^\d{4}-\d{2}$/.test(trimmed)) {
    const [yStr, mStr] = trimmed.slice(0, 7).split('-');
    const y = Number(yStr);
    const m = Number(mStr);
    if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return null;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    normalized = `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}T23:59:59Z`;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    normalized = `${trimmed}T00:00:00Z`;
  } else {
    normalized = trimmed;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Reconciles Spotify's authoritative live `resume_point` with historical listening estimates.
 *
 * Rules:
 * 1. Spotify `fullyPlayed === true` is authoritative `'completed'`.
 * 2. Spotify `fullyPlayed === false` is authoritative NOT-completed — even if live progress is
 *    >= 88% or historical accumulated listening exceeded duration (rewind!). Always trust
 *    Spotify's live `resumePositionMs`.
 * 3. When live Spotify `resume_point` is absent (`null`/`undefined`), historical estimates NEVER
 *    claim authoritative `'completed'` — uncertainty is preserved (`likely_completed`, `in_progress`,
 *    `abandoned`, or `unknown`).
 */
export function resolveEpisodeProgress(
  candidate: IPodcastCandidate,
  histState: IPodcastEpisodeState | undefined,
): {
  status: TPodcastEpisodeStatus;
  progressSource: TPodcastProgressSource;
  verifiedWithSpotify: boolean;
  rewindDetected: boolean;
  completionPercent: number;
  remainingMinutes: number | null;
} {
  const durationMs = candidate.durationMs ?? histState?.durationMs;
  const hasDuration = Boolean(durationMs && durationMs > 0);
  const histMs = histState?.totalListenedMs ?? 0;

  // Case 1: Spotify live `fully_played === true` (authoritative completed)
  if (candidate.fullyPlayed === true) {
    return {
      status: 'completed',
      progressSource: 'spotify_live',
      verifiedWithSpotify: true,
      rewindDetected: Boolean(histState?.rewindSuspected),
      completionPercent: 100,
      remainingMinutes: hasDuration ? 0 : null,
    };
  }

  // Case 2: Spotify live `fully_played === false` (authoritative NOT completed!)
  if (candidate.fullyPlayed === false) {
    const rawResumeMs =
      typeof candidate.resumePositionMs === 'number' &&
      Number.isFinite(candidate.resumePositionMs) &&
      candidate.resumePositionMs > 0
        ? candidate.resumePositionMs
        : 0;
    const clampedResumeMs = hasDuration ? Math.min(rawResumeMs, durationMs!) : rawResumeMs;
    const completionRatio = hasDuration ? clampNumber(clampedResumeMs / durationMs!, 0, 1) : 0;

    // Rewind detected when historical accumulated listening significantly exceeds current live position
    const rewindDetected = Boolean(
      histState?.rewindSuspected || (histMs > 0 && histMs > clampedResumeMs + 120_000),
    );

    // NEVER promote to `'completed'` when Spotify explicitly reports `fully_played === false`!
    const status: TPodcastEpisodeStatus = clampedResumeMs >= 30_000 ? 'in_progress' : 'unheard';
    const remainingMs = hasDuration ? Math.max(0, durationMs! - clampedResumeMs) : null;

    return {
      status,
      progressSource: 'spotify_live',
      verifiedWithSpotify: true,
      rewindDetected,
      completionPercent: roundNum(completionRatio * 100, 1),
      remainingMinutes: remainingMs !== null ? roundNum(remainingMs / 60_000, 1) : null,
    };
  }

  // Case 3: No live Spotify `resume_point` available (unverified)
  if (histState) {
    // Normalize legacy 'completed' from older serialized profiles into 'likely_completed' so
    // unverified history NEVER masquerades as authoritative Spotify completion.
    const safeStatus: TPodcastEpisodeStatus =
      histState.status === 'completed' ? 'likely_completed' : histState.status;
    const rewindDetected = Boolean(
      histState.rewindSuspected || (hasDuration && histMs > durationMs! * 1.05),
    );
    const completionRatio = rewindDetected
      ? Math.min(0.75, histState.estimatedCompletion)
      : hasDuration
        ? clampNumber(histMs / durationMs!, 0, 1)
        : histState.estimatedCompletion;
    const remainingMs = hasDuration
      ? Math.max(0, durationMs! * (1 - completionRatio))
      : null;

    return {
      status: safeStatus,
      progressSource: 'history_estimate',
      verifiedWithSpotify: false,
      rewindDetected,
      completionPercent: roundNum(completionRatio * 100, 1),
      remainingMinutes: remainingMs !== null ? roundNum(remainingMs / 60_000, 1) : null,
    };
  }

  // Case 4: No live resume_point and no historical record -> unknown
  return {
    status: 'unknown',
    progressSource: 'unknown',
    verifiedWithSpotify: false,
    rewindDetected: false,
    completionPercent: 0,
    remainingMinutes: hasDuration ? roundNum(durationMs! / 60_000, 1) : null,
  };
}

/**
 * Computes multi-horizon show loyalty in [0, 1].
 */
function computeShowLoyalty(
  showProf: IPodcastShowProfile | undefined,
  candidate: IPodcastCandidate,
): number {
  const savedBonus = candidate.isSavedShow ? 0.14 : candidate.isSavedEpisode ? 0.10 : 0;
  if (!showProf) return savedBonus;

  const weightedHours =
    0.45 * showProf.shortHours + 0.35 * showProf.mediumHours + 0.20 * showProf.longHours;
  const volumeScore = clampNumber(Math.log1p(weightedHours * 2.2) / Math.log1p(45), 0, 1);
  const completionPosterior = showProf.alpha / (showProf.alpha + showProf.beta);
  const depthScore = clampNumber(Math.log1p(showProf.episodeCount) / Math.log1p(25), 0, 1);

  return clampNumber(
    0.50 * volumeScore + 0.30 * completionPosterior + 0.20 * depthScore + savedBonus * 0.5,
    0,
    1,
  );
}

/**
 * Computes 2-hop show-graph diffusion from recent/active podcast shows.
 */
function computeShowGraphDiffusion(
  podcast: IPodcastProfile,
  recentShowNames: string[],
  nowMs: number,
): Map<string, number> {
  const seeds = new Map<string, number>();

  for (let i = 0; i < recentShowNames.length; i += 1) {
    const key = normalizeShowKey(recentShowNames[i]!);
    if (key) {
      seeds.set(key, (seeds.get(key) ?? 0) + Math.pow(0.82, i));
    }
  }

  // If caller didn't pass recentShowNames, seed from the user's most recently active shows
  if (seeds.size === 0) {
    const recentActive = Object.values(podcast.shows)
      .filter((s) => s.totalHours >= 0.2)
      .sort((a, b) => b.shortHours - a.shortHours || b.lastPlayedMs - a.lastPlayedMs)
      .slice(0, 6);
    for (const s of recentActive) {
      const ageDays = Math.max(0, (nowMs - s.lastPlayedMs) / 86_400_000);
      const w = Math.exp(-ageDays / 45) * clampNumber(Math.log1p(s.shortHours * 4), 0.2, 1.5);
      if (w > 0.05) seeds.set(s.key, w);
    }
  }

  const diffusion = new Map<string, number>();
  const seedSum = [...seeds.values()].reduce((a, b) => a + b, 0);
  if (seedSum <= 0) return diffusion;

  const hop1 = new Map<string, number>();
  for (const [seedKey, sw] of seeds) {
    const normW = sw / seedSum;
    const neighbors = podcast.showGraph[seedKey];
    if (!neighbors) continue;
    for (const edge of neighbors) {
      const contrib = normW * edge.weight;
      diffusion.set(edge.key, (diffusion.get(edge.key) ?? 0) + contrib);
      hop1.set(edge.key, (hop1.get(edge.key) ?? 0) + contrib);
    }
  }
  for (const [midKey, mw] of hop1) {
    if (mw < 0.05) continue;
    const neighbors = podcast.showGraph[midKey];
    if (!neighbors) continue;
    for (const edge of neighbors) {
      if (seeds.has(edge.key)) continue;
      diffusion.set(edge.key, (diffusion.get(edge.key) ?? 0) + 0.38 * mw * edge.weight);
    }
  }

  for (const [k, v] of diffusion) {
    diffusion.set(k, clampNumber(Math.tanh(v * 2.2), 0, 1));
  }
  return diffusion;
}

/**
 * Bilingual (Persian + English) BM25 + learned-interest topic scorer.
 * Blends explicit `topicQuery` matching (if provided) with learned `topicVocabulary` affinity.
 */
function computeBilingualTopicMatch(
  candidate: IPodcastCandidate,
  podcast: IPodcastProfile,
  queryTokens: string[],
): { score: number; matchedLearnedTerms: string[]; matchedQueryTerms: string[] } {
  const titleTokens = tokenizeBilingual(`${candidate.showName} ${candidate.title}`);
  const descTokens = tokenizeBilingual((candidate.description ?? '').slice(0, 600));
  const docLen = Math.max(1, titleTokens.length + descTokens.length);
  const avgDocLen = 28;
  const k1 = 1.4;
  const b = 0.65;

  // Term frequency with 2x weight on title/show name tokens
  const tf = new Map<string, number>();
  for (const t of titleTokens) tf.set(t, (tf.get(t) ?? 0) + 2.0);
  for (const t of descTokens) tf.set(t, (tf.get(t) ?? 0) + 1.0);

  // 1. Learned bilingual topic vocabulary match
  let learnedSum = 0;
  const learnedHits: Array<{ term: string; val: number }> = [];
  for (const [term, freq] of tf) {
    const vocab = podcast.topicVocabulary[term];
    if (!vocab) continue;
    const bm25Tf = (freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * docLen) / avgDocLen));
    const contrib = vocab.weight * Math.min(2.5, vocab.idf) * bm25Tf;
    learnedSum += contrib;
    learnedHits.push({ term, val: contrib });
  }
  const learnedScore = clampNumber(Math.tanh(learnedSum * 0.24), 0, 1);
  learnedHits.sort((a, b2) => b2.val - a.val);
  const matchedLearnedTerms = learnedHits.slice(0, 3).map((h) => h.term);

  // 2. Explicit topic query BM25 match (when user asked for a specific topic)
  let queryScore = 0;
  const matchedQueryTerms: string[] = [];
  if (queryTokens.length > 0) {
    let qHits = 0;
    for (const qt of queryTokens) {
      const exactFreq = tf.get(qt) ?? 0;
      if (exactFreq > 0) {
        const bm25 = (exactFreq * (k1 + 1)) / (exactFreq + k1 * (1 - b + (b * docLen) / avgDocLen));
        qHits += clampNumber(bm25, 0.7, 1.35);
        matchedQueryTerms.push(qt);
      } else {
        // Prefix match for Persian/English morphological variants
        for (const docTerm of tf.keys()) {
          if (docTerm.length >= 3 && (docTerm.startsWith(qt) || qt.startsWith(docTerm))) {
            qHits += 0.65;
            matchedQueryTerms.push(qt);
            break;
          }
        }
      }
    }
    queryScore = clampNumber(qHits / queryTokens.length, 0, 1);
  }

  const score =
    queryTokens.length > 0
      ? clampNumber(0.68 * queryScore + 0.32 * learnedScore, 0, 1)
      : learnedScore;

  return { score, matchedLearnedTerms, matchedQueryTerms };
}

/** Smooth Gaussian duration fit between remaining episode length and target budget. */
function computeDurationFit(
  remainingMinutes: number | null,
  targetMinutes: number,
  strictness: number,
): number {
  if (remainingMinutes === null || remainingMinutes <= 0) return 0.45;
  const diff = remainingMinutes - targetMinutes;
  // Slightly more tolerant of episodes slightly shorter than budget than way longer
  const sigma = diff > 0 ? Math.max(12, targetMinutes * (0.42 / strictness)) : Math.max(16, targetMinutes * (0.65 / strictness));
  return clampNumber(Math.exp(-(diff * diff) / (2 * sigma * sigma)), 0, 1);
}

/** Smooth release freshness vs evergreen balance. */
function computeFreshnessFit(
  releaseDateMs: number | null,
  nowMs: number,
  showFreshnessAffinity: number,
  mode: TPodcastRecommendationMode,
): number {
  if (releaseDateMs === null) return 0.35;
  const ageDays = Math.max(0, (nowMs - releaseDateMs) / 86_400_000);
  const halfLife = mode === 'fresh' ? 18 : 45 + (1 - showFreshnessAffinity) * 90;
  const freshCurve = Math.pow(0.5, ageDays / halfLife);
  // Evergreen floor ensures great storytelling back-catalog episodes aren't zeroed out
  const evergreenFloor = mode === 'fresh' ? 0.05 : 0.25 * (1 - showFreshnessAffinity);
  return clampNumber(Math.max(freshCurve, evergreenFloor), 0, 1);
}

interface IScoredPodcastInternal {
  candidate: IPodcastCandidate;
  showKey: string;
  episodeStatus: TPodcastEpisodeStatus;
  progressSource: TPodcastProgressSource;
  verifiedWithSpotify: boolean;
  rewindDetected: boolean;
  completionPercent: number;
  remainingMinutes: number | null;
  bucket: TPodcastRecommendationBucket;
  breakdown: IPodcastScoreBreakdown;
  primaryReason: string;
  reasons: string[];
}

function classifyPodcastBucket(
  status: TPodcastEpisodeStatus,
  b: IPodcastScoreBreakdown,
  showProf: IPodcastShowProfile | undefined,
  mode: TPodcastRecommendationMode,
  hasBudget: boolean,
): TPodcastRecommendationBucket {
  if (status === 'in_progress' && b.resumeUtility >= 0.45) return 'resume';
  if (mode === 'commute' || (hasBudget && b.durationFit >= 0.78 && b.circadianLift >= 0.15)) {
    return 'commute_fit';
  }
  if (b.topicMatch >= 0.48 && (!showProf || showProf.totalHours < 0.5 || mode === 'discovery')) {
    return 'topic_match';
  }
  if (!showProf || showProf.episodeCount <= 1 || b.explorationBonus >= 0.55) {
    return 'explore';
  }
  return 'loyal_fresh';
}

function buildPodcastReasons(
  b: IPodcastScoreBreakdown,
  showProf: IPodcastShowProfile | undefined,
  status: TPodcastEpisodeStatus,
  completionPercent: number,
  remainingMinutes: number | null,
  matchedTerms: string[],
  budgetMinutes: number | null,
  localHour: number,
): { primaryReason: string; reasons: string[] } {
  const items: Array<{ score: number; text: string }> = [];

  if (status === 'in_progress' && b.resumeUtility >= 0.35) {
    const remStr = remainingMinutes !== null ? ` (~${Math.round(remainingMinutes)} min left)` : '';
    items.push({
      score: b.resumeUtility * 1.45,
      text: `Resume in-progress episode at ${Math.round(completionPercent)}%${remStr}`,
    });
  }
  if (b.showMomentum >= 0.28 && showProf && showProf.momentumRatio > 1.25) {
    items.push({
      score: b.showMomentum * 1.25,
      text: `Currently bingeing ${showProf.name} (${showProf.momentumRatio.toFixed(1)}x recent momentum)`,
    });
  }
  if (b.showLoyalty >= 0.42 && showProf) {
    items.push({
      score: b.showLoyalty * 1.15,
      text: `Loyal show favorite (${showProf.totalHours.toFixed(1)}h across ${showProf.episodeCount} episodes)`,
    });
  }
  if (b.topicMatch >= 0.32) {
    const termNote = matchedTerms.length > 0 ? `: ${matchedTerms.slice(0, 3).join(', ')}` : '';
    items.push({
      score: b.topicMatch * 1.2,
      text: `Strong topic fit for your interests${termNote}`,
    });
  }
  if (b.showGraphDiffusion >= 0.24) {
    items.push({
      score: b.showGraphDiffusion * 1.05,
      text: 'Frequently co-listened alongside your recent podcast rotation',
    });
  }
  if (b.durationFit >= 0.72 && remainingMinutes !== null) {
    items.push({
      score: b.durationFit * (budgetMinutes ? 1.1 : 0.75),
      text: budgetMinutes
        ? `Fits your ~${Math.round(budgetMinutes)}-minute budget (${Math.round(remainingMinutes)} min)`
        : `Matches your typical podcast session length (${Math.round(remainingMinutes)} min)`,
    });
  }
  if (b.circadianLift >= 0.20) {
    const period =
      localHour >= 5 && localHour < 12
        ? 'morning'
        : localHour >= 12 && localHour < 17
          ? 'afternoon'
          : localHour >= 17 && localHour < 22
            ? 'evening'
            : 'late-night';
    items.push({
      score: b.circadianLift * 0.9,
      text: `Matches your ${period} podcast listening routine`,
    });
  }
  if (b.freshnessFit >= 0.72) {
    items.push({
      score: b.freshnessFit * 0.8,
      text: 'Fresh release ready to queue',
    });
  }
  if (b.explorationBonus >= 0.45 && (!showProf || showProf.episodeCount <= 1)) {
    items.push({
      score: b.explorationBonus * 0.95,
      text: 'High-upside discovery aligned with your bilingual topic profile',
    });
  }

  items.sort((a, b2) => b2.score - a.score);
  const reasons = items.slice(0, 3).map((x) => x.text);
  if (reasons.length === 0) {
    reasons.push('Balanced fit across your podcast listening profile');
  }
  return { primaryReason: reasons[0]!, reasons };
}

/**
 * Ranks podcast episode candidates using the V3 Adaptive Podcast Engine.
 */
export function rankPodcastCandidates(
  profile: IEngineProfileV3,
  request: IPodcastRecommendationRequest,
): IPodcastRecommendationResult {
  const podcast = profile.podcast;
  const mode: TPodcastRecommendationMode = request.mode ?? 'auto';
  const limit = clampNumber(request.limit ?? 10, 1, 50);
  const nowMs = request.nowMs ?? Math.max(Date.now(), profile.asOfMs);
  const timeZone = request.timeZone ?? profile.timeZone ?? 'UTC';
  const local = getLocalTimeParts(nowMs, timeZone);
  const excludeCompleted = request.excludeCompleted !== false;
  const excludeLikelyCompleted = request.excludeLikelyCompleted !== false;
  const releaseRange = request.releaseRange ?? 'any';

  const weights = PODCAST_MODE_WEIGHTS[mode];
  const maxPerShow = Math.max(1, request.maxPerShow ?? weights.defaultMaxPerShow);
  const budgetMinutes =
    typeof request.budgetMinutes === 'number' && request.budgetMinutes > 0
      ? request.budgetMinutes
      : null;
  const targetMinutes = budgetMinutes ?? podcast.typicalSessionMinutes ?? 35;
  const durationStrictness = budgetMinutes ? (mode === 'commute' ? 1.4 : 1.15) : 0.75;

  const excluded = new Set<string>(request.excludeUris ?? []);
  const queryTokens = tokenizeBilingual(request.topicQuery ?? '');
  const showDiffusion = computeShowGraphDiffusion(podcast, request.recentShowNames ?? [], nowMs);
  const totalLogShows = Math.log(Math.max(5, podcast.uniqueEpisodes + 2));

  const maxReleaseAgeMs =
    releaseRange === 'month'
      ? 31 * 86_400_000
      : releaseRange === 'two_months'
        ? 62 * 86_400_000
        : null;

  const scoredByCanonical = new Map<string, IScoredPodcastInternal>();
  let filteredCompletedCount = 0;
  let filteredLikelyCompletedCount = 0;
  let filteredReleaseRangeCount = 0;

  for (const candidate of request.candidates) {
    if (!candidate.uri || excluded.has(candidate.uri)) continue;

    const showKey = normalizeShowKey(candidate.showName);
    const canonicalKey = buildCanonicalEpisodeKey(candidate.showName, candidate.title);

    // Lookup historical episode state via exact URI or canonical title fallback
    const histUri = podcast.episodes[candidate.uri]
      ? candidate.uri
      : podcast.canonicalEpisodeToUri[canonicalKey];
    const histState = histUri ? podcast.episodes[histUri] : undefined;

    const progress = resolveEpisodeProgress(candidate, histState);
    const { status, progressSource, verifiedWithSpotify, rewindDetected, completionPercent, remainingMinutes } =
      progress;

    if (excludeCompleted && status === 'completed') {
      filteredCompletedCount += 1;
      continue;
    }
    if (excludeCompleted && excludeLikelyCompleted && status === 'likely_completed') {
      filteredLikelyCompletedCount += 1;
      continue;
    }

    // Strict release date window filter (`month` / `two_months`):
    // Preserve existing Drive UX — undated or out-of-window episodes do not bypass an explicit date range.
    const releaseMs = parseReleaseDateMs(candidate.releaseDate, candidate.releaseDatePrecision);
    if (maxReleaseAgeMs !== null) {
      if (releaseMs === null || nowMs - releaseMs > maxReleaseAgeMs) {
        filteredReleaseRangeCount += 1;
        continue;
      }
    }

    const showProf = showKey ? podcast.shows[showKey] : undefined;

    // 1. Multi-horizon show loyalty
    const showLoyalty = computeShowLoyalty(showProf, candidate);

    // 2. Show binge momentum
    const showMomentum = showProf
      ? clampNumber(Math.log2(showProf.momentumRatio) / 2.2, -0.4, 1)
      : 0;

    // 3. 2-hop show-graph co-listening diffusion
    const showGraphDiffusion = showKey ? (showDiffusion.get(showKey) ?? 0) : 0;

    // 4. Bilingual BM25 + learned-interest topic match
    const topicRes = computeBilingualTopicMatch(candidate, podcast, queryTokens);
    const topicMatch = topicRes.score;

    // 5. Resume continuity utility
    let resumeUtility = 0;
    if (status === 'in_progress') {
      const ratio = completionPercent / 100;
      // Peaks smoothly between 12% and 78% listened
      const curve = ratio < 0.12 ? 0.55 + (ratio / 0.12) * 0.45 : 1.0 - Math.max(0, ratio - 0.78) * 1.6;
      const recencyFactor = histState
        ? Math.exp(-Math.max(0, nowMs - histState.lastPlayedMs) / (60 * 86_400_000))
        : 0.9;
      resumeUtility = clampNumber(curve * (0.45 + 0.55 * recencyFactor), 0.25, 1.0);
    }

    // 6. Duration budget fit
    const durationFit = computeDurationFit(remainingMinutes, targetMinutes, durationStrictness);

    // 7. Circadian + weekend lift
    const circadianLift = computeCircadianLift(
      showProf?.hourlyProfile,
      podcast.globalHourlyProfile,
      local.hour,
      showProf?.sessionCount ?? 0,
      4,
    );

    // 8. Freshness vs evergreen curve
    const freshnessFit = computeFreshnessFit(
      releaseMs,
      nowMs,
      showProf?.freshnessAffinity ?? 0.55,
      mode,
    );

    // 9. Bayesian UCB exploration bonus for unheard shows / episodes matching topics or show graph
    const showEvidence = showProf ? showProf.alpha + showProf.beta : 3.0;
    const ucb = clampNumber(Math.sqrt((1.1 * totalLogShows) / showEvidence) / 2.0, 0, 1);
    const discoveryAnchor = clampNumber(
      0.55 * topicMatch + 0.35 * showGraphDiffusion + 0.10 * freshnessFit,
      0,
      1,
    );
    const noveltyGate = !showProf || showProf.episodeCount <= 2 ? 1.0 : 0.25;
    const explorationBonus = clampNumber(noveltyGate * ucb * (0.25 + 0.75 * discoveryAnchor), 0, 1);

    // 10. Abandonment penalty
    let abandonmentPenalty = 0;
    if (status === 'abandoned') {
      abandonmentPenalty = 0.75;
    } else if (showProf && showProf.episodeCount >= 3) {
      const abandonRate = showProf.abandonedEpisodes / showProf.episodeCount;
      if (abandonRate > 0.45) {
        abandonmentPenalty = clampNumber((abandonRate - 0.45) / 0.55, 0, 0.85);
      }
    }

    // Dynamic query boost when user explicitly asked for a topic
    const topicW = queryTokens.length > 0 ? Math.max(weights.topicMatch, 0.36) : weights.topicMatch;

    const rawRelevance =
      weights.showLoyalty * showLoyalty +
      weights.showMomentum * showMomentum +
      weights.showGraphDiffusion * showGraphDiffusion +
      topicW * topicMatch +
      weights.resumeUtility * resumeUtility +
      weights.durationFit * durationFit +
      weights.circadianLift * circadianLift +
      weights.freshnessFit * freshnessFit +
      weights.explorationBonus * explorationBonus -
      weights.abandonmentPenalty * abandonmentPenalty;

    const breakdown: IPodcastScoreBreakdown = {
      showLoyalty: roundNum(showLoyalty, 4),
      showMomentum: roundNum(showMomentum, 4),
      showGraphDiffusion: roundNum(showGraphDiffusion, 4),
      topicMatch: roundNum(topicMatch, 4),
      resumeUtility: roundNum(resumeUtility, 4),
      durationFit: roundNum(durationFit, 4),
      circadianLift: roundNum(circadianLift, 4),
      freshnessFit: roundNum(freshnessFit, 4),
      explorationBonus: roundNum(explorationBonus, 4),
      abandonmentPenalty: roundNum(abandonmentPenalty, 4),
      mmrDiversityAdjustment: 0,
      rawRelevance: roundNum(rawRelevance, 4),
      finalScore: roundNum(rawRelevance, 4),
    };

    const bucket = classifyPodcastBucket(status, breakdown, showProf, mode, budgetMinutes !== null);
    const matchedTerms =
      topicRes.matchedQueryTerms.length > 0 ? topicRes.matchedQueryTerms : topicRes.matchedLearnedTerms;
    const { primaryReason, reasons } = buildPodcastReasons(
      breakdown,
      showProf,
      status,
      completionPercent,
      remainingMinutes,
      matchedTerms,
      budgetMinutes,
      local.hour,
    );

    const existing = scoredByCanonical.get(canonicalKey);
    if (!existing || breakdown.rawRelevance > existing.breakdown.rawRelevance) {
      scoredByCanonical.set(canonicalKey, {
        candidate,
        showKey,
        episodeStatus: status,
        progressSource,
        verifiedWithSpotify,
        rewindDetected,
        completionPercent,
        remainingMinutes,
        bucket,
        breakdown,
        primaryReason,
        reasons,
      });
    }
  }

  const pool = [...scoredByCanonical.values()].sort(
    (a, b) => b.breakdown.rawRelevance - a.breakdown.rawRelevance || a.candidate.uri.localeCompare(b.candidate.uri),
  );
  const rerankPool = pool.slice(0, Math.max(limit * 6, 80));

  const maxRel = rerankPool[0]?.breakdown.rawRelevance ?? 1;
  const minRel = rerankPool[rerankPool.length - 1]?.breakdown.rawRelevance ?? 0;
  const relSpan = Math.max(0.2, maxRel - minRel);

  // MMR show diversity re-ranking
  const selected: IScoredPodcastInternal[] = [];
  const showCounts = new Map<string, number>();
  const used = new Set<number>();

  while (selected.length < limit && used.size < rerankPool.length) {
    let bestIdx = -1;
    let bestMmr = -Infinity;
    let bestAdj = 0;
    const prevShow = selected.length > 0 ? selected[selected.length - 1]!.showKey : null;

    for (let i = 0; i < rerankPool.length; i += 1) {
      if (used.has(i)) continue;
      const item = rerankPool[i]!;
      const count = showCounts.get(item.showKey) ?? 0;
      if (item.showKey && count >= maxPerShow) continue;

      const normRel = (item.breakdown.rawRelevance - minRel) / relSpan;
      let maxSim = 0;
      for (const chosen of selected) {
        if (item.showKey && item.showKey === chosen.showKey) {
          maxSim = 1.0;
          break;
        }
        const edge = podcast.showGraph[item.showKey]?.find((e) => e.key === chosen.showKey);
        if (edge && edge.weight * 0.55 > maxSim) {
          maxSim = edge.weight * 0.55;
        }
      }

      const backToBackPenalty = prevShow && item.showKey === prevShow ? 0.20 : 0;
      const adj = -((1 - weights.diversityLambda) * maxSim + backToBackPenalty);
      const mmr = weights.diversityLambda * normRel + adj;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIdx = i;
        bestAdj = adj;
      }
    }

    if (bestIdx === -1) {
      break;
    }

    used.add(bestIdx);
    const chosen = rerankPool[bestIdx]!;
    if (chosen.showKey) {
      showCounts.set(chosen.showKey, (showCounts.get(chosen.showKey) ?? 0) + 1);
    }
    chosen.breakdown.mmrDiversityAdjustment = roundNum(bestAdj, 4);
    chosen.breakdown.finalScore = roundNum(chosen.breakdown.rawRelevance + bestAdj * 0.22, 4);
    selected.push(chosen);
  }

  const recommendations: IRankedPodcastItem[] = selected.map((item, idx) => ({
    rank: idx + 1,
    candidate: item.candidate,
    showKey: item.showKey,
    episodeStatus: item.episodeStatus,
    progressSource: item.progressSource,
    verifiedWithSpotify: item.verifiedWithSpotify,
    ...(item.rewindDetected ? { rewindDetected: true } : {}),
    completionPercent: item.completionPercent,
    remainingMinutes: item.remainingMinutes,
    bucket: item.bucket,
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
    budgetMinutes,
    candidateCount: request.candidates.length,
    filteredCompletedCount,
    filteredLikelyCompletedCount,
    filteredReleaseRangeCount,
    recommendations,
  };
}
