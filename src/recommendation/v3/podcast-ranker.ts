// Portable V3 Podcast Ranker & Live Resume Verification Helpers.
// Supports two ranking strategies:
// - `decayed_show_hours_90d` (default): proven 90-day decayed show-hours baseline
//   combined with live-verified resume continuity, explicit topic/budget matching,
//   and all safety/date/diversity filters.
// - `v3_adaptive` (opt-in): multi-horizon show loyalty, binge momentum, show-graph
//   diffusion, bilingual (Persian + English) BM25 + learned-interest topic matching,
//   circadian lift, freshness vs evergreen balance, Bayesian UCB exploration, and MMR.

import {
  DEFAULT_PODCAST_FETCH_CONCURRENCY,
  runBoundedWave,
} from './concurrency.js';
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
  TPodcastRankingStrategy,
  TPodcastRecommendationBucket,
  TPodcastRecommendationMode,
} from './types.js';

const SPOTIFY_EPISODE_URI_RE = /^spotify:episode:([A-Za-z0-9]{22})$/;
const DIRECT_VERIFIED_SOURCES = new Set(['spotify_live_verified', 'history_in_progress_verified']);

export interface ILiveSpotifyEpisodeLike {
  id?: string;
  uri: string;
  name: string;
  description?: string | null;
  duration_ms?: number;
  release_date?: string;
  release_date_precision?: string;
  explicit?: boolean;
  external_urls?: { spotify?: string };
  show?: { name?: string; uri?: string } | null;
  resume_point?: {
    fully_played?: boolean;
    resume_position_ms?: number;
  } | null;
}

export interface IPodcastResumeVerifierClient {
  getEpisode(id: string): Promise<ILiveSpotifyEpisodeLike>;
}

export interface IVerifyPodcastResumeOptions {
  mode: TPodcastRecommendationMode;
  maxVerifyCalls?: number;
  maxHistoricalToVerify?: number;
  concurrency?: number;
  /** A previous Spotify wave exhausted its retry budget; preserve uncertainty without new reads. */
  skipVerification?: boolean;
}

export interface IVerifyPodcastResumeResult {
  verifiedCount: number;
  finishedOmittedCount: number;
  unverifiedHistoricalOmitted: number;
  unverifiedExistingCount: number;
  warnings: string[];
}

function extractEpisodeId(uri: string): string | null {
  const m = SPOTIFY_EPISODE_URI_RE.exec(uri);
  return m ? m[1]! : null;
}

function liveEpisodeToCandidate(
  episode: ILiveSpotifyEpisodeLike,
  source: string,
): IPodcastCandidate {
  return {
    uri: episode.uri,
    title: episode.name,
    showName: episode.show?.name ?? 'Unknown Show',
    showUri: episode.show?.uri,
    description: episode.description ?? undefined,
    durationMs: episode.duration_ms,
    releaseDate: episode.release_date,
    releaseDatePrecision:
      episode.release_date_precision === 'day' ||
      episode.release_date_precision === 'month' ||
      episode.release_date_precision === 'year'
        ? episode.release_date_precision
        : undefined,
    explicit: episode.explicit,
    url: episode.external_urls?.spotify,
    fullyPlayed: episode.resume_point?.fully_played ?? null,
    resumePositionMs: episode.resume_point?.resume_position_ms ?? null,
    source,
  };
}

/**
 * Merges two candidates representing the same Spotify episode URI while enforcing strict
 * precedence for authoritative live Spotify `resume_point` fields:
 * - A valid boolean `fullyPlayed` ALWAYS overrides `null`/`undefined`.
 * - Direct `getEpisode` live verification overrides list-endpoint payloads.
 * - Between two list-endpoint payloads with boolean `fullyPlayed`, `fullyPlayed === true`
 *   wins over `false` (fail-safe against recommending already-finished episodes).
 * - Saved-show/saved-episode flags and missing metadata are unioned/backfilled cleanly.
 */
export function mergePodcastCandidate(
  existing: IPodcastCandidate,
  incoming: IPodcastCandidate,
): IPodcastCandidate {
  const existingHasLive = typeof existing.fullyPlayed === 'boolean';
  const incomingHasLive = typeof incoming.fullyPlayed === 'boolean';
  const existingDirect = DIRECT_VERIFIED_SOURCES.has(existing.source ?? '');
  const incomingDirect = DIRECT_VERIFIED_SOURCES.has(incoming.source ?? '');

  let fullyPlayed: boolean | null | undefined = null;
  let resumePositionMs: number | null | undefined = null;
  let source = existing.source ?? incoming.source;

  if (!existingHasLive && incomingHasLive) {
    fullyPlayed = incoming.fullyPlayed;
    resumePositionMs = incoming.resumePositionMs ?? null;
    source = incoming.source ?? existing.source;
  } else if (existingHasLive && !incomingHasLive) {
    fullyPlayed = existing.fullyPlayed;
    resumePositionMs = existing.resumePositionMs ?? null;
    source = existing.source ?? incoming.source;
  } else if (existingHasLive && incomingHasLive) {
    if (incomingDirect && !existingDirect) {
      fullyPlayed = incoming.fullyPlayed;
      resumePositionMs = incoming.resumePositionMs ?? null;
      source = incoming.source ?? existing.source;
    } else if (existingDirect && !incomingDirect) {
      fullyPlayed = existing.fullyPlayed;
      resumePositionMs = existing.resumePositionMs ?? null;
      source = existing.source ?? incoming.source;
    } else if (incoming.fullyPlayed === true && existing.fullyPlayed === false) {
      fullyPlayed = true;
      resumePositionMs = incoming.resumePositionMs ?? existing.resumePositionMs ?? null;
      source = incoming.source ?? existing.source;
    } else if (existing.fullyPlayed === true && incoming.fullyPlayed === false) {
      fullyPlayed = true;
      resumePositionMs = existing.resumePositionMs ?? incoming.resumePositionMs ?? null;
      source = existing.source ?? incoming.source;
    } else {
      fullyPlayed = existing.fullyPlayed;
      const existingPosValid =
        typeof existing.resumePositionMs === 'number' && Number.isFinite(existing.resumePositionMs);
      const incomingPosValid =
        typeof incoming.resumePositionMs === 'number' && Number.isFinite(incoming.resumePositionMs);
      resumePositionMs = existingPosValid
        ? existing.resumePositionMs
        : incomingPosValid
          ? incoming.resumePositionMs
          : null;
      source = existing.source ?? incoming.source;
    }
  }

  const showName =
    existing.showName && existing.showName !== 'Unknown Show'
      ? existing.showName
      : incoming.showName || existing.showName || 'Unknown Show';

  return {
    uri: existing.uri || incoming.uri,
    title: existing.title || incoming.title,
    showName,
    showUri: existing.showUri ?? incoming.showUri,
    description: existing.description || incoming.description,
    durationMs: existing.durationMs ?? incoming.durationMs,
    releaseDate: existing.releaseDate ?? incoming.releaseDate,
    releaseDatePrecision: existing.releaseDatePrecision ?? incoming.releaseDatePrecision,
    explicit: existing.explicit ?? incoming.explicit,
    url: existing.url ?? incoming.url,
    fullyPlayed,
    resumePositionMs,
    isSavedShow: Boolean(existing.isSavedShow || incoming.isSavedShow) || undefined,
    isSavedEpisode: Boolean(existing.isSavedEpisode || incoming.isSavedEpisode) || undefined,
    source,
  };
}

function lookupHistoricalEpisodeState(
  podcast: IPodcastProfile,
  candidate: Pick<IPodcastCandidate, 'uri' | 'showName' | 'title'>,
): IPodcastEpisodeState | undefined {
  if (podcast.episodes[candidate.uri]) {
    return podcast.episodes[candidate.uri];
  }
  const canonicalKey = buildCanonicalEpisodeKey(candidate.showName, candidate.title);
  const histUri = podcast.canonicalEpisodeToUri[canonicalKey];
  return histUri ? podcast.episodes[histUri] : undefined;
}

/**
 * Shared live Spotify `resume_point` verifier used identically by both local (`src/tools`)
 * and hosted (`worker/engine-v3`) podcast recommendation tools.
 *
 * Guarantees:
 * 1. Every candidate already in `candidateMap` that lacks live `resume_point` and matches
 *    historical listening (or any unverified candidate when `mode === 'resume'`) is verified
 *    via `spotify.getEpisode`, unless a previous wave exhausted the rate-limit retry budget.
 * 2. Historical `in_progress` episodes not yet verified in `candidateMap` are verified via
 *    `spotify.getEpisode` in `resume`/`auto` mode.
 * 3. Live `fully_played === true` updates existing candidates (so ranker filters them as
 *    completed) and omits history-only episodes.
 * 4. Missing `resume_point` (e.g. missing `user-read-playback-position` scope) or API errors
 *    NEVER fabricate progress: history-only episodes are omitted, and existing candidates stay
 *    strictly unverified (`fullyPlayed: null, resumePositionMs: null`) with explicit warnings.
 */
export async function verifyPodcastResumeCandidates(
  candidateMap: Map<string, IPodcastCandidate>,
  profile: IEngineProfileV3,
  spotify: IPodcastResumeVerifierClient,
  options: IVerifyPodcastResumeOptions,
): Promise<IVerifyPodcastResumeResult> {
  const maxVerifyCalls = Math.max(1, options.maxVerifyCalls ?? 10);
  const maxHistoricalToVerify = Math.max(0, options.maxHistoricalToVerify ?? 8);
  const warnings: string[] = [];

  let verifiedCount = 0;
  let finishedOmittedCount = 0;
  let unverifiedHistoricalOmitted = 0;
  let unverifiedExistingCount = 0;

  interface IVerifyTarget {
    uri: string;
    isExisting: boolean;
    priority: number;
  }

  const targets = new Map<string, IVerifyTarget>();

  // 1. Inspect ALL existing candidates lacking live Spotify `resume_point`
  for (const [uri, candidate] of candidateMap) {
    if (typeof candidate.fullyPlayed === 'boolean') continue;
    const hist = lookupHistoricalEpisodeState(profile.podcast, candidate);
    if (hist?.status === 'in_progress') {
      targets.set(uri, { uri, isExisting: true, priority: 100 });
    } else if (hist) {
      targets.set(uri, { uri, isExisting: true, priority: 70 });
    } else if (options.mode === 'resume') {
      targets.set(uri, { uri, isExisting: true, priority: 50 });
    }
  }

  // 2. Add top historical in-progress episodes not yet live-verified in `candidateMap`
  if (options.mode === 'resume' || options.mode === 'auto') {
    const inProg = Object.values(profile.podcast.episodes)
      .filter((e) => e.status === 'in_progress')
      .sort((a, b) => b.lastPlayedMs - a.lastPlayedMs)
      .slice(0, maxHistoricalToVerify);

    for (let i = 0; i < inProg.length; i += 1) {
      const ep = inProg[i]!;
      const existing = candidateMap.get(ep.uri);
      if (existing && typeof existing.fullyPlayed === 'boolean') {
        // Already live-verified from another Spotify endpoint
        continue;
      }
      if (!targets.has(ep.uri)) {
        targets.set(ep.uri, {
          uri: ep.uri,
          isExisting: Boolean(existing),
          priority: existing ? 100 : 80 - i,
        });
      }
    }
  }

  const orderedTargets = [...targets.values()].sort((a, b) => b.priority - a.priority);

  interface ISelectedVerifyTarget {
    target: IVerifyTarget;
    episodeId: string;
  }

  const selectedTargets: ISelectedVerifyTarget[] = [];
  for (const target of orderedTargets) {
    const episodeId = extractEpisodeId(target.uri);
    if (!episodeId || selectedTargets.length >= maxVerifyCalls) {
      if (target.isExisting) {
        unverifiedExistingCount += 1;
      } else {
        unverifiedHistoricalOmitted += 1;
      }
      continue;
    }
    selectedTargets.push({ target, episodeId });
  }

  const concurrency = options.concurrency ?? DEFAULT_PODCAST_FETCH_CONCURRENCY;
  const verifyResults = options.skipVerification
    ? selectedTargets.map(() => ({ status: 'skipped' as const, reason: 'Rate limited in a previous wave' }))
    : await runBoundedWave(
    selectedTargets,
    ({ episodeId }) => spotify.getEpisode(episodeId),
    { concurrency, stopOnRateLimit: true },
  );

  for (let i = 0; i < selectedTargets.length; i += 1) {
    const { target } = selectedTargets[i]!;
    const result = verifyResults[i]!;

    if (result.status !== 'fulfilled') {
      if (target.isExisting) {
        unverifiedExistingCount += 1;
      } else {
        unverifiedHistoricalOmitted += 1;
      }
      continue;
    }

    const liveEp = result.value;
    if (typeof liveEp?.resume_point?.fully_played !== 'boolean') {
      if (target.isExisting) {
        unverifiedExistingCount += 1;
      } else {
        unverifiedHistoricalOmitted += 1;
      }
      continue;
    }

    verifiedCount += 1;
    const liveCandidate = liveEpisodeToCandidate(
      liveEp,
      target.isExisting ? 'spotify_live_verified' : 'history_in_progress_verified',
    );

    if (liveEp.resume_point.fully_played === true) {
      finishedOmittedCount += 1;
      if (target.isExisting) {
        const prev = candidateMap.get(target.uri);
        if (prev) {
          candidateMap.set(target.uri, mergePodcastCandidate(prev, liveCandidate));
        }
      }
      // History-only finished episodes are omitted cleanly without adding to candidateMap
      continue;
    }

    // Live Spotify confirms fully_played === false
    const prev = candidateMap.get(target.uri);
    if (prev) {
      candidateMap.set(target.uri, mergePodcastCandidate(prev, liveCandidate));
    } else {
      candidateMap.set(target.uri, liveCandidate);
    }
  }

  if (unverifiedHistoricalOmitted > 0) {
    warnings.push(
      `Omitted ${unverifiedHistoricalOmitted} historical in-progress episode(s) because live Spotify resume_point could not be verified (check user-read-playback-position scope).`,
    );
  }
  if (unverifiedExistingCount > 0) {
    warnings.push(
      `Kept ${unverifiedExistingCount} episode(s) with unknown live playback progress because Spotify did not return resume_point (omitted from resume bucket).`,
    );
  }

  return {
    verifiedCount,
    finishedOmittedCount,
    unverifiedHistoricalOmitted,
    unverifiedExistingCount,
    warnings,
  };
}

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
 * Strict rules:
 * 1. Spotify `fullyPlayed === true` is authoritative `'completed'`.
 * 2. Spotify `fullyPlayed === false` is authoritative NOT-completed — even if live progress is
 *    >= 88% or historical accumulated listening exceeded duration (rewind). Progress percentages
 *    and remaining minutes come strictly from live `resumePositionMs`.
 * 3. When live Spotify `resume_point` is absent (`null`/`undefined`):
 *    - Historically heavily listened episodes remain `'likely_completed'` (`progressSource: 'history_estimate'`,
 *      `verifiedWithSpotify: false`, `completionPercent: null`, `remainingMinutes: null`).
 *    - ALL other episodes (including historically `in_progress` or `abandoned` episodes!) remain
 *      strictly `'unknown'` (`progressSource: 'unknown'`, `verifiedWithSpotify: false`,
 *      `completionPercent: null`, `remainingMinutes: null`) — NEVER fabricated as an active resume!
 */
export function resolveEpisodeProgress(
  candidate: IPodcastCandidate,
  histState: IPodcastEpisodeState | undefined,
): {
  status: TPodcastEpisodeStatus;
  progressSource: TPodcastProgressSource;
  verifiedWithSpotify: boolean;
  rewindDetected: boolean;
  completionPercent: number | null;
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
      completionPercent: hasDuration ? roundNum(completionRatio * 100, 1) : null,
      remainingMinutes: remainingMs !== null ? roundNum(remainingMs / 60_000, 1) : null,
    };
  }

  // Case 3: No live Spotify `resume_point` available (unverified)
  if (histState && (histState.status === 'likely_completed' || histState.status === 'completed')) {
    const rewindDetected = Boolean(
      histState.rewindSuspected || (hasDuration && histMs > durationMs! * 1.05),
    );
    return {
      status: 'likely_completed',
      progressSource: 'history_estimate',
      verifiedWithSpotify: false,
      rewindDetected,
      completionPercent: null,
      remainingMinutes: null,
    };
  }

  // Case 4: Unverified episode (including historically in_progress/abandoned or unheard without resume_point)
  // Unknown progress MUST remain explicitly unknown — never fabricate completion % or resume state!
  return {
    status: 'unknown',
    progressSource: 'unknown',
    verifiedWithSpotify: false,
    rewindDetected: Boolean(histState?.rewindSuspected),
    completionPercent: null,
    remainingMinutes: null,
  };
}

function getShowDecayedHours90d(showProf: IPodcastShowProfile | undefined): number {
  if (!showProf) return 0;
  if (typeof showProf.decayedHours90d === 'number' && Number.isFinite(showProf.decayedHours90d)) {
    return Math.max(0, showProf.decayedHours90d);
  }
  // Backward-compatible fallback for older compact profiles built prior to slot 22
  return Math.sqrt(Math.max(0, showProf.shortHours * showProf.mediumHours));
}

/**
 * Computes multi-horizon show loyalty in [0, 1] (used by opt-in `v3_adaptive` strategy).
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

  const tf = new Map<string, number>();
  for (const t of titleTokens) tf.set(t, (tf.get(t) ?? 0) + 2.0);
  for (const t of descTokens) tf.set(t, (tf.get(t) ?? 0) + 1.0);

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
  const sigma =
    diff > 0
      ? Math.max(12, targetMinutes * (0.42 / strictness))
      : Math.max(16, targetMinutes * (0.65 / strictness));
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
  completionPercent: number | null;
  remainingMinutes: number | null;
  bucket: TPodcastRecommendationBucket;
  breakdown: IPodcastScoreBreakdown;
  primaryReason: string;
  reasons: string[];
}

function classifyPodcastBucket(
  status: TPodcastEpisodeStatus,
  verifiedWithSpotify: boolean,
  b: IPodcastScoreBreakdown,
  showProf: IPodcastShowProfile | undefined,
  mode: TPodcastRecommendationMode,
  hasBudget: boolean,
): TPodcastRecommendationBucket {
  if (verifiedWithSpotify && status === 'in_progress' && b.resumeUtility >= 0.45) return 'resume';
  if (mode === 'commute' || (hasBudget && b.durationFit >= 0.78)) {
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
  rankingStrategy: TPodcastRankingStrategy,
  b: IPodcastScoreBreakdown,
  showProf: IPodcastShowProfile | undefined,
  decayedHours90d: number,
  status: TPodcastEpisodeStatus,
  verifiedWithSpotify: boolean,
  completionPercent: number | null,
  remainingMinutes: number | null,
  matchedTerms: string[],
  budgetMinutes: number | null,
  localHour: number,
): { primaryReason: string; reasons: string[] } {
  const items: Array<{ score: number; text: string }> = [];

  if (verifiedWithSpotify && status === 'in_progress' && b.resumeUtility >= 0.35) {
    const pctStr = completionPercent !== null ? ` at ${Math.round(completionPercent)}%` : '';
    const remStr = remainingMinutes !== null ? ` (~${Math.round(remainingMinutes)} min left)` : '';
    items.push({
      score: b.resumeUtility * 1.45,
      text: `Resume live Spotify in-progress episode${pctStr}${remStr}`,
    });
  }

  if (rankingStrategy === 'decayed_show_hours_90d') {
    if (showProf && decayedHours90d > 0.05) {
      items.push({
        score: b.showLoyalty * 1.25,
        text: `Top recent show by 90-day decayed listening (${decayedHours90d.toFixed(1)}h decayed, ${showProf.totalHours.toFixed(1)}h total)`,
      });
    }
  } else {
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
    if (b.showGraphDiffusion >= 0.24) {
      items.push({
        score: b.showGraphDiffusion * 1.05,
        text: 'Frequently co-listened alongside your recent podcast rotation',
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
  }

  if (b.topicMatch >= 0.32) {
    const termNote = matchedTerms.length > 0 ? `: ${matchedTerms.slice(0, 3).join(', ')}` : '';
    items.push({
      score: b.topicMatch * 1.2,
      text: `Strong topic fit for your interests${termNote}`,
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
    reasons.push(
      rankingStrategy === 'decayed_show_hours_90d'
        ? 'Candidate from your saved shows or search results'
        : 'Balanced fit across your podcast listening profile',
    );
  }
  return { primaryReason: reasons[0]!, reasons };
}

/**
 * Ranks podcast episode candidates.
 * Defaults to `decayed_show_hours_90d` (the simpler 90-day decayed-show-hours baseline
 * validated on offline benchmarks); `v3_adaptive` remains opt-in.
 * Strictly enforces live Spotify `resume_point` verification for all resume recommendations.
 */
export function rankPodcastCandidates(
  profile: IEngineProfileV3,
  request: IPodcastRecommendationRequest,
): IPodcastRecommendationResult {
  const podcast = profile.podcast;
  const mode: TPodcastRecommendationMode = request.mode ?? 'auto';
  const rankingStrategy: TPodcastRankingStrategy = request.rankingStrategy ?? 'decayed_show_hours_90d';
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
  const showDiffusion =
    rankingStrategy === 'v3_adaptive'
      ? computeShowGraphDiffusion(podcast, request.recentShowNames ?? [], nowMs)
      : new Map<string, number>();
  const totalLogShows = Math.log(Math.max(5, podcast.uniqueEpisodes + 2));

  // Monotone normalization ceiling for 90-day decayed show hours across the profile
  let maxDecayed90d = 1;
  for (const show of Object.values(podcast.shows)) {
    const d90 = getShowDecayedHours90d(show);
    if (d90 > maxDecayed90d) maxDecayed90d = d90;
  }

  const maxReleaseAgeMs =
    releaseRange === 'month'
      ? 31 * 86_400_000
      : releaseRange === 'two_months'
        ? 62 * 86_400_000
        : null;

  const scoredByCanonical = new Map<string, IScoredPodcastInternal>();
  let filteredCompletedCount = 0;
  let filteredLikelyCompletedCount = 0;
  let filteredUnverifiedResumeCount = 0;
  let filteredReleaseRangeCount = 0;

  for (const candidate of request.candidates) {
    if (!candidate.uri || excluded.has(candidate.uri)) continue;

    const showKey = normalizeShowKey(candidate.showName);
    const canonicalKey = buildCanonicalEpisodeKey(candidate.showName, candidate.title);

    const histState = lookupHistoricalEpisodeState(podcast, candidate);
    const progress = resolveEpisodeProgress(candidate, histState);
    const {
      status,
      progressSource,
      verifiedWithSpotify,
      rewindDetected,
      completionPercent,
      remainingMinutes,
    } = progress;

    if (excludeCompleted && status === 'completed') {
      filteredCompletedCount += 1;
      continue;
    }
    if (excludeCompleted && excludeLikelyCompleted && status === 'likely_completed') {
      filteredLikelyCompletedCount += 1;
      continue;
    }

    // Strict resume-mode gate: NEVER return unverified, finished, or 0-progress episodes in `resume` mode
    if (mode === 'resume') {
      if (!verifiedWithSpotify) {
        filteredUnverifiedResumeCount += 1;
        continue;
      }
      if (status !== 'in_progress') {
        continue;
      }
    }

    // Strict release date window filter (`month` / `two_months`)
    const releaseMs = parseReleaseDateMs(candidate.releaseDate, candidate.releaseDatePrecision);
    if (maxReleaseAgeMs !== null) {
      if (releaseMs === null || nowMs - releaseMs > maxReleaseAgeMs) {
        filteredReleaseRangeCount += 1;
        continue;
      }
    }

    const showProf = showKey ? podcast.shows[showKey] : undefined;
    const decayed90d = getShowDecayedHours90d(showProf);
    const decayedShowScore = showProf
      ? clampNumber(Math.log1p(decayed90d) / Math.log1p(maxDecayed90d), 0, 1)
      : 0;
    const savedTieBreaker = candidate.isSavedShow ? 0.12 : candidate.isSavedEpisode ? 0.08 : 0;

    // Live-verified resume utility ONLY (never computed for unverified candidates!)
    let resumeUtility = 0;
    if (verifiedWithSpotify && status === 'in_progress') {
      const ratio = completionPercent !== null ? completionPercent / 100 : 0.35;
      const curve =
        ratio < 0.12 ? 0.55 + (ratio / 0.12) * 0.45 : 1.0 - Math.max(0, ratio - 0.78) * 1.6;
      const recencyFactor = histState
        ? Math.exp(-Math.max(0, nowMs - histState.lastPlayedMs) / (60 * 86_400_000))
        : 0.9;
      resumeUtility = clampNumber(curve * (0.45 + 0.55 * recencyFactor), 0.25, 1.0);
    }

    const topicRes = computeBilingualTopicMatch(candidate, podcast, queryTokens);
    const topicMatch = topicRes.score;
    const durationFit = computeDurationFit(remainingMinutes, targetMinutes, durationStrictness);
    const freshnessFit = computeFreshnessFit(
      releaseMs,
      nowMs,
      showProf?.freshnessAffinity ?? 0.55,
      mode,
    );

    const showEvidence = showProf ? showProf.alpha + showProf.beta : 3.0;
    const ucb = clampNumber(Math.sqrt((1.1 * totalLogShows) / showEvidence) / 2.0, 0, 1);
    const discoveryAnchor = clampNumber(
      0.55 * topicMatch + 0.35 * (showKey ? (showDiffusion.get(showKey) ?? 0) : 0) + 0.10 * freshnessFit,
      0,
      1,
    );
    const noveltyGate = !showProf || showProf.episodeCount <= 2 ? 1.0 : 0.25;
    const explorationBonus = clampNumber(noveltyGate * ucb * (0.25 + 0.75 * discoveryAnchor), 0, 1);

    let showLoyalty: number;
    let showMomentum = 0;
    let showGraphDiffusion = 0;
    let circadianLift = 0;
    let abandonmentPenalty = 0;
    let rawRelevance: number;

    if (rankingStrategy === 'decayed_show_hours_90d') {
      showLoyalty = decayedShowScore;
      const queryBoost = queryTokens.length > 0 ? 0.42 * topicMatch : 0;

      if (mode === 'resume') {
        rawRelevance =
          0.55 * resumeUtility +
          0.38 * decayedShowScore +
          0.07 * durationFit +
          queryBoost;
      } else if (mode === 'commute' || budgetMinutes !== null) {
        rawRelevance =
          0.56 * decayedShowScore +
          0.28 * durationFit +
          0.10 * resumeUtility +
          0.06 * savedTieBreaker +
          queryBoost;
      } else if (mode === 'fresh') {
        rawRelevance =
          0.68 * decayedShowScore +
          0.24 * freshnessFit +
          0.05 * resumeUtility +
          0.03 * savedTieBreaker +
          queryBoost;
      } else if (mode === 'discovery') {
        rawRelevance =
          0.24 * decayedShowScore +
          0.42 * topicMatch +
          0.24 * explorationBonus +
          0.10 * freshnessFit;
      } else {
        // Default `auto`: exact 90-day decayed show-hours primary ranking + live-verified resume boost
        rawRelevance =
          0.86 * decayedShowScore +
          0.10 * resumeUtility +
          0.04 * savedTieBreaker +
          queryBoost;
      }
    } else {
      showLoyalty = computeShowLoyalty(showProf, candidate);
      showMomentum = showProf
        ? clampNumber(Math.log2(showProf.momentumRatio) / 2.2, -0.4, 1)
        : 0;
      showGraphDiffusion = showKey ? (showDiffusion.get(showKey) ?? 0) : 0;
      circadianLift = computeCircadianLift(
        showProf?.hourlyProfile,
        podcast.globalHourlyProfile,
        local.hour,
        showProf?.sessionCount ?? 0,
        4,
      );

      if (histState?.status === 'abandoned') {
        abandonmentPenalty = 0.75;
      } else if (showProf && showProf.episodeCount >= 3) {
        const abandonRate = showProf.abandonedEpisodes / showProf.episodeCount;
        if (abandonRate > 0.45) {
          abandonmentPenalty = clampNumber((abandonRate - 0.45) / 0.55, 0, 0.85);
        }
      }

      const topicW = queryTokens.length > 0 ? Math.max(weights.topicMatch, 0.36) : weights.topicMatch;
      rawRelevance =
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
    }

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

    const bucket = classifyPodcastBucket(
      status,
      verifiedWithSpotify,
      breakdown,
      showProf,
      mode,
      budgetMinutes !== null,
    );
    const matchedTerms =
      topicRes.matchedQueryTerms.length > 0 ? topicRes.matchedQueryTerms : topicRes.matchedLearnedTerms;
    const { primaryReason, reasons } = buildPodcastReasons(
      rankingStrategy,
      breakdown,
      showProf,
      decayed90d,
      status,
      verifiedWithSpotify,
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
    (a, b) =>
      b.breakdown.rawRelevance - a.breakdown.rawRelevance ||
      a.candidate.uri.localeCompare(b.candidate.uri),
  );
  const rerankPool = pool.slice(0, Math.max(limit * 6, 80));

  const maxRel = rerankPool[0]?.breakdown.rawRelevance ?? 1;
  const minRel = rerankPool[rerankPool.length - 1]?.breakdown.rawRelevance ?? 0;
  const relSpan = Math.max(0.2, maxRel - minRel);

  const effectiveDiversityLambda =
    rankingStrategy === 'decayed_show_hours_90d' && mode === 'auto' ? 0.90 : weights.diversityLambda;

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
        if (rankingStrategy === 'v3_adaptive') {
          const edge = podcast.showGraph[item.showKey]?.find((e) => e.key === chosen.showKey);
          if (edge && edge.weight * 0.55 > maxSim) {
            maxSim = edge.weight * 0.55;
          }
        }
      }

      const backToBackPenalty = prevShow && item.showKey === prevShow ? 0.20 : 0;
      const adj = -((1 - effectiveDiversityLambda) * maxSim + backToBackPenalty);
      const mmr = effectiveDiversityLambda * normRel + adj;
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
    rankingStrategy,
    asOfMs: nowMs,
    localHour: local.hour,
    isWeekend: local.isWeekend,
    budgetMinutes,
    candidateCount: request.candidates.length,
    filteredCompletedCount,
    filteredLikelyCompletedCount,
    filteredUnverifiedResumeCount,
    filteredReleaseRangeCount,
    recommendations,
  };
}
