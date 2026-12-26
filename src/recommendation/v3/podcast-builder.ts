// Portable V3 Podcast Taste Profile Trainer.
// Handles multi-session resumable episode consumption, multi-horizon show loyalty &
// binge momentum, show-to-show co-listening graphs, bilingual Persian+English IDF-weighted
// topic modeling, and circadian listening curves.

import {
  buildCanonicalEpisodeKey,
  clampNumber,
  exponentialDecay,
  getLocalTimeParts,
  normalizeShowKey,
  roundNum,
  smoothHourlyHistogram,
  tokenizeBilingual,
} from './normalize.js';
import type {
  IPodcastEpisodeState,
  IPodcastInteraction,
  IPodcastProfile,
  IPodcastShowProfile,
  IPodcastTopicTerm,
  ISparseNeighbor,
  TPodcastEpisodeStatus,
} from './types.js';

export interface IPodcastProfileBuildOptions {
  asOfMs?: number;
  timeZone?: string;
  /** Maximum episode states retained in serialized profile (default 2500). */
  maxEpisodes?: number;
  /** Maximum topic vocabulary terms retained (default 450). */
  maxTopicTerms?: number;
  /** Top-K neighbors per show in co-listening graph (default 12). */
  maxShowNeighbors?: number;
}

const SHOW_SHORT_HALF_LIFE_DAYS = 30;
const SHOW_DECAYED_90D_HALF_LIFE_DAYS = 90;
const SHOW_MEDIUM_HALF_LIFE_DAYS = 180;
const SHOW_LONG_HALF_LIFE_DAYS = 365;
const CO_WINDOW_MS = 5 * 86_400_000; // 5-day rolling window for show co-listening

const BETA_PRIOR_ALPHA = 1.5;
const BETA_PRIOR_BETA = 1.5;

interface IMutableEpisodeAcc {
  uri: string;
  canonicalKey: string;
  title: string;
  showKey: string;
  showName: string;
  totalListenedMs: number;
  durationMs?: number;
  sessionKeys: Set<string>;
  chunkCount: number;
  anyTrackDone: boolean;
  firstPlayedMs: number;
  lastPlayedMs: number;
  description?: string;
}

interface IMutableShowAcc {
  key: string;
  name: string;
  showUri?: string;
  shortHours: number;
  decayedHours90d: number;
  mediumHours: number;
  longHours: number;
  totalHours: number;
  sessionCount: number;
  days: Set<string>;
  firstPlayedMs: number;
  lastPlayedMs: number;
  hourlyCounts: number[];
  weekendMass: number;
  totalMass: number;
  termWeights: Map<string, number>;
  episodeDurationsMin: number[];
}

function median(values: number[], fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

/**
 * Classifies a multi-session aggregated podcast episode from historical listening ONLY.
 *
 * IMPORTANT: Historical listening cannot prove Spotify's authoritative `fully_played` state.
 * Therefore this function NEVER returns `'completed'`; at most it returns `'likely_completed'`
 * (when `trackdone` was recorded or non-rewound coverage is high) and flags `rewindSuspected`
 * whenever accumulated `totalListenedMs` exceeds episode duration (since rewinds inflate
 * cumulative listening time without advancing playback to the end).
 */
export function classifyEpisodeState(
  totalListenedMs: number,
  durationMs: number | undefined,
  anyTrackDone: boolean,
  lastPlayedMs: number,
  asOfMs: number,
  showTypicalMin: number,
): { estimatedCompletion: number; status: TPodcastEpisodeStatus; rewindSuspected: boolean } {
  const hasKnownDuration = Boolean(durationMs && durationMs >= 120_000);
  const effectiveDurationMs = hasKnownDuration
    ? durationMs!
    : Math.max(20, showTypicalMin) * 60_000;

  const rawRatio = totalListenedMs / effectiveDurationMs;
  const rewindSuspected = hasKnownDuration && rawRatio > 1.05;

  // When a rewind is suspected without `trackdone`, accumulated time overestimates position;
  // cap estimated completion conservatively instead of treating it as finished.
  const estimatedCompletion = anyTrackDone
    ? 1.0
    : rewindSuspected
      ? roundNum(clampNumber(Math.min(0.75, rawRatio * 0.5), 0.1, 0.75), 3)
      : clampNumber(rawRatio, 0, 1);

  const daysSinceLast = Math.max(0, (asOfMs - lastPlayedMs) / 86_400_000);

  if (anyTrackDone) {
    return {
      estimatedCompletion: 1.0,
      status: 'likely_completed',
      rewindSuspected,
    };
  }

  // Only treat known-duration, non-rewound high coverage as likely_completed (still unverified).
  if (hasKnownDuration && !rewindSuspected && estimatedCompletion >= 0.90) {
    return {
      estimatedCompletion: roundNum(estimatedCompletion, 3),
      status: 'likely_completed',
      rewindSuspected: false,
    };
  }

  // Brief taste (< 3 min) and untouched for a week -> abandoned
  if (totalListenedMs < 180_000 && daysSinceLast >= 7) {
    return {
      estimatedCompletion: roundNum(estimatedCompletion, 3),
      status: 'abandoned',
      rewindSuspected,
    };
  }

  // Small progress (< 12%) untouched for > 45 days -> abandoned
  if (estimatedCompletion < 0.12 && totalListenedMs < 360_000 && daysSinceLast >= 45) {
    return {
      estimatedCompletion: roundNum(estimatedCompletion, 3),
      status: 'abandoned',
      rewindSuspected,
    };
  }

  return {
    estimatedCompletion: roundNum(estimatedCompletion, 3),
    status: 'in_progress',
    rewindSuspected,
  };
}

/**
 * Trains the complete V3 Podcast Profile from archive + observer podcast interactions.
 */
export function buildPodcastProfile(
  interactions: IPodcastInteraction[],
  options: IPodcastProfileBuildOptions = {},
): IPodcastProfile {
  const timeZone = options.timeZone ?? 'UTC';
  const maxEpisodes = options.maxEpisodes ?? 2_500;
  const maxTopicTerms = options.maxTopicTerms ?? 450;
  const maxShowNeighbors = options.maxShowNeighbors ?? 12;

  if (interactions.length === 0) {
    return {
      totalInteractions: 0,
      totalHours: 0,
      uniqueShows: 0,
      uniqueEpisodes: 0,
      globalHourlyProfile: new Array<number>(24).fill(roundNum(1 / 24, 5)),
      globalWeekendShare: 0.2857,
      typicalSessionMinutes: 35,
      shows: {},
      episodes: {},
      canonicalEpisodeToUri: {},
      showGraph: {},
      topicVocabulary: {},
    };
  }

  const sorted = [...interactions].sort((a, b) => a.timestampMs - b.timestampMs);
  const asOfMs = options.asOfMs ?? sorted[sorted.length - 1]!.timestampMs;

  const episodeMap = new Map<string, IMutableEpisodeAcc>();
  const showMap = new Map<string, IMutableShowAcc>();
  const globalHourlyRaw = new Array<number>(24).fill(0);
  let globalWeekendMass = 0;
  let globalTotalMass = 0;
  let totalHoursAll = 0;

  // Track listening sessions for typicalSessionMinutes and show co-listening timeline
  const sessionDurationsMin: number[] = [];
  const showTimeline: Array<{ showKey: string; timestampMs: number; weight: number }> = [];

  let activeSessionMs = 0;
  let lastSessionTs = -Infinity;
  let lastShowKey: string | null = null;
  let sessionIndex = 0;

  for (const event of sorted) {
    if (!event.showName) continue;
    if (event.timestampMs > asOfMs + 60_000) continue;

    const ms = Math.max(0, event.msPlayed || 0);
    if (ms < 5_000) continue; // Ignore accidental 0-4s taps

    const showKey = normalizeShowKey(event.showName);
    if (!showKey) continue;

    const canonicalKey = buildCanonicalEpisodeKey(event.showName, event.episodeTitle || event.uri);
    const epKey = event.uri && event.uri.startsWith('spotify:episode:') ? event.uri : canonicalKey;

    // Split podcast sessions on 45-minute inactivity gaps
    if (event.timestampMs - lastSessionTs > 45 * 60_000) {
      if (activeSessionMs >= 120_000) {
        sessionDurationsMin.push(activeSessionMs / 60_000);
      }
      activeSessionMs = 0;
      sessionIndex += 1;
    }
    activeSessionMs += ms;
    lastSessionTs = event.timestampMs;

    const sourceScale =
      event.source === 'observer'
        ? clampNumber(event.confidence ?? 0.9, 0.4, 1.0)
        : 1.0;

    const hours = (ms / 3_600_000) * sourceScale;
    totalHoursAll += hours;

    const ageMs = Math.max(0, asOfMs - event.timestampMs);
    const dShort = exponentialDecay(ageMs, SHOW_SHORT_HALF_LIFE_DAYS);
    const d90 = exponentialDecay(ageMs, SHOW_DECAYED_90D_HALF_LIFE_DAYS);
    const dMedium = exponentialDecay(ageMs, SHOW_MEDIUM_HALF_LIFE_DAYS);
    const dLong = exponentialDecay(ageMs, SHOW_LONG_HALF_LIFE_DAYS);
    const local = getLocalTimeParts(event.timestampMs, timeZone);

    // Update Episode accumulator
    let epAcc = episodeMap.get(epKey);
    if (!epAcc) {
      epAcc = {
        uri: epKey,
        canonicalKey,
        title: event.episodeTitle || 'Untitled Episode',
        showKey,
        showName: event.showName,
        totalListenedMs: 0,
        durationMs: event.durationMs,
        sessionKeys: new Set(),
        chunkCount: 0,
        anyTrackDone: false,
        firstPlayedMs: event.timestampMs,
        lastPlayedMs: event.timestampMs,
        description: event.description,
      };
      episodeMap.set(epKey, epAcc);
    } else {
      if (!epAcc.durationMs && event.durationMs) epAcc.durationMs = event.durationMs;
      if (!epAcc.description && event.description) epAcc.description = event.description;
      if (event.timestampMs < epAcc.firstPlayedMs) epAcc.firstPlayedMs = event.timestampMs;
      if (event.timestampMs > epAcc.lastPlayedMs) epAcc.lastPlayedMs = event.timestampMs;
    }

    epAcc.totalListenedMs += ms;
    epAcc.chunkCount += 1;
    epAcc.sessionKeys.add(event.sessionId ?? `s_${sessionIndex}`);
    if ((event.reasonEnd ?? '').toLowerCase() === 'trackdone') {
      epAcc.anyTrackDone = true;
    }

    // Update Show accumulator
    let sAcc = showMap.get(showKey);
    if (!sAcc) {
      sAcc = {
        key: showKey,
        name: event.showName,
        showUri: event.showUri,
        shortHours: 0,
        decayedHours90d: 0,
        mediumHours: 0,
        longHours: 0,
        totalHours: 0,
        sessionCount: 0,
        days: new Set(),
        firstPlayedMs: event.timestampMs,
        lastPlayedMs: event.timestampMs,
        hourlyCounts: new Array<number>(24).fill(0),
        weekendMass: 0,
        totalMass: 0,
        termWeights: new Map(),
        episodeDurationsMin: [],
      };
      showMap.set(showKey, sAcc);
    } else {
      if (!sAcc.showUri && event.showUri) sAcc.showUri = event.showUri;
      if (event.timestampMs < sAcc.firstPlayedMs) sAcc.firstPlayedMs = event.timestampMs;
      if (event.timestampMs > sAcc.lastPlayedMs) sAcc.lastPlayedMs = event.timestampMs;
    }

    sAcc.shortHours += hours * dShort;
    sAcc.decayedHours90d += hours * d90;
    sAcc.mediumHours += hours * dMedium;
    sAcc.longHours += hours * dLong;
    sAcc.totalHours += hours;
    if (lastShowKey !== showKey || activeSessionMs === ms) {
      sAcc.sessionCount += 1;
    }
    lastShowKey = showKey;
    sAcc.days.add(local.dayKey);

    const circadianW = Math.min(1.5, hours * 2.0) * (0.35 + 0.65 * dLong);
    sAcc.hourlyCounts[local.hour]! += circadianW;
    sAcc.totalMass += circadianW;
    if (local.isWeekend) sAcc.weekendMass += circadianW;

    globalHourlyRaw[local.hour]! += circadianW;
    globalTotalMass += circadianW;
    if (local.isWeekend) globalWeekendMass += circadianW;

    if (ms >= 180_000) {
      showTimeline.push({
        showKey,
        timestampMs: event.timestampMs,
        weight: clampNumber(hours * 2.5, 0.2, 2.0) * (0.3 + 0.7 * dLong),
      });
    }
  }

  if (activeSessionMs >= 120_000) {
    sessionDurationsMin.push(activeSessionMs / 60_000);
  }

  const globalHourlyProfile = smoothHourlyHistogram(globalHourlyRaw, 1.5, 1.5);
  const globalWeekendShare =
    globalTotalMass > 0 ? roundNum(globalWeekendMass / globalTotalMass, 4) : 0.2857;
  const typicalSessionMinutes = roundNum(clampNumber(median(sessionDurationsMin, 32), 10, 120), 1);

  // First pass: estimate each show's typical episode listening duration
  for (const ep of episodeMap.values()) {
    const sAcc = showMap.get(ep.showKey);
    if (!sAcc) continue;
    if (ep.durationMs && ep.durationMs >= 180_000) {
      sAcc.episodeDurationsMin.push(ep.durationMs / 60_000);
    } else if (ep.anyTrackDone || ep.chunkCount >= 2 || ep.totalListenedMs >= 35 * 60_000) {
      sAcc.episodeDurationsMin.push(ep.totalListenedMs / 60_000);
    }
  }

  const showTypicalMinMap = new Map<string, number>();
  for (const [key, sAcc] of showMap) {
    showTypicalMinMap.set(key, roundNum(clampNumber(median(sAcc.episodeDurationsMin, 38), 8, 180), 1));
  }

  // Second pass: classify episodes, compute show Beta posteriors & bilingual topic weights
  const showEpStats = new Map<
    string,
    { count: number; completed: number; inProgress: number; abandoned: number; alpha: number; beta: number }
  >();
  const allEpisodeStates: Array<{ state: IPodcastEpisodeState; canonicalKey: string; sortScore: number }> = [];

  // Document frequency across shows for bilingual IDF
  const termShowSet = new Map<string, Set<string>>();

  for (const ep of episodeMap.values()) {
    const typicalMin = showTypicalMinMap.get(ep.showKey) ?? 38;
    const { estimatedCompletion, status, rewindSuspected } = classifyEpisodeState(
      ep.totalListenedMs,
      ep.durationMs,
      ep.anyTrackDone,
      ep.lastPlayedMs,
      asOfMs,
      typicalMin,
    );

    const state: IPodcastEpisodeState = {
      uri: ep.uri,
      title: ep.title,
      showKey: ep.showKey,
      showName: ep.showName,
      totalListenedMs: ep.totalListenedMs,
      ...(ep.durationMs ? { durationMs: ep.durationMs } : {}),
      sessionCount: ep.sessionKeys.size,
      firstPlayedMs: ep.firstPlayedMs,
      lastPlayedMs: ep.lastPlayedMs,
      estimatedCompletion,
      status,
      ...(rewindSuspected ? { rewindSuspected: true } : {}),
    };

    const recencyBoost = exponentialDecay(Math.max(0, asOfMs - ep.lastPlayedMs), 180);
    const sortScore =
      (status === 'in_progress' ? 5 : 1) +
      recencyBoost * 3 +
      Math.log1p(ep.totalListenedMs / 60_000);
    allEpisodeStates.push({ state, canonicalKey: ep.canonicalKey, sortScore });

    // Update show Beta posterior & episode status counts
    let stats = showEpStats.get(ep.showKey);
    if (!stats) {
      stats = {
        count: 0,
        completed: 0,
        inProgress: 0,
        abandoned: 0,
        alpha: BETA_PRIOR_ALPHA,
        beta: BETA_PRIOR_BETA,
      };
      showEpStats.set(ep.showKey, stats);
    }
    stats.count += 1;
    const epDecay = 0.35 + 0.65 * exponentialDecay(Math.max(0, asOfMs - ep.lastPlayedMs), 365);
    if (status === 'completed' || status === 'likely_completed') {
      stats.completed += 1;
      stats.alpha += 1.0 * epDecay;
    } else if (status === 'in_progress') {
      stats.inProgress += 1;
      stats.alpha += (0.45 + 0.55 * estimatedCompletion) * epDecay;
    } else if (status === 'abandoned') {
      stats.abandoned += 1;
      stats.beta += 0.9 * epDecay;
    }

    // Feed bilingual tokens from engaged episode titles & descriptions into show topic profile
    // (Show-name tokens are added once per show below so 150-episode show names don't drown out real topics.)
    if (ep.totalListenedMs >= 180_000) {
      const sAcc = showMap.get(ep.showKey);
      if (sAcc) {
        const epHoursW = clampNumber(ep.totalListenedMs / 1_800_000, 0.25, 2.5) * epDecay;
        const uniqueTokens = new Set<string>([
          ...tokenizeBilingual(ep.title),
          ...(ep.description ? tokenizeBilingual(ep.description.slice(0, 280)) : []),
        ]);
        for (const token of uniqueTokens) {
          sAcc.termWeights.set(token, (sAcc.termWeights.get(token) ?? 0) + epHoursW);
          let set = termShowSet.get(token);
          if (!set) {
            set = new Set();
            termShowSet.set(token, set);
          }
          set.add(ep.showKey);
        }
      }
    }
  }

  // Add show-name tokens once per engaged show (weighted gently by log hours)
  for (const sAcc of showMap.values()) {
    if (sAcc.totalHours < 0.15) continue;
    const showNameW = clampNumber(Math.log1p(sAcc.totalHours), 0.2, 2.0);
    for (const token of new Set(tokenizeBilingual(sAcc.name))) {
      sAcc.termWeights.set(token, (sAcc.termWeights.get(token) ?? 0) + showNameW);
      let set = termShowSet.get(token);
      if (!set) {
        set = new Set();
        termShowSet.set(token, set);
      }
      set.add(sAcc.key);
    }
  }

  // Build bilingual IDF-weighted global topic vocabulary
  const totalEngagedShows = Math.max(1, [...showMap.values()].filter((s) => s.totalHours >= 0.08).length);
  const globalTermScores = new Map<string, { rawWeight: number; idf: number; showCount: number }>();

  for (const [token, showsSet] of termShowSet) {
    const df = showsSet.size;
    const idf = Math.log((totalEngagedShows + 1.5) / (df + 0.7)) + 0.6;
    let rawWeight = 0;
    for (const showKey of showsSet) {
      rawWeight += showMap.get(showKey)?.termWeights.get(token) ?? 0;
    }
    // Reward terms appearing across >=2 shows so cross-show topics surface above show brand names
    const breadthBoost = df >= 2 ? 1 + 0.45 * Math.log(df) : 0.55;
    const weighted = Math.log1p(rawWeight) * idf * breadthBoost;
    if (weighted >= 0.25) {
      globalTermScores.set(token, { rawWeight: weighted, idf, showCount: df });
    }
  }

  const sortedTerms = [...globalTermScores.entries()]
    .sort((a, b) => b[1].rawWeight - a[1].rawWeight || a[0].localeCompare(b[0]))
    .slice(0, maxTopicTerms);

  const maxTermWeight = sortedTerms[0]?.[1].rawWeight ?? 1;
  const topicVocabulary: Record<string, IPodcastTopicTerm> = {};
  for (const [term, info] of sortedTerms) {
    topicVocabulary[term] = {
      term,
      weight: roundNum(clampNumber(info.rawWeight / maxTermWeight, 0, 1), 4),
      idf: roundNum(info.idf, 4),
      showCount: info.showCount,
    };
  }

  // Finalize Show profiles
  let totalShortHours = 0;
  let totalLongHours = 0;
  for (const sAcc of showMap.values()) {
    totalShortHours += sAcc.shortHours;
    totalLongHours += sAcc.longHours;
  }

  const shows: Record<string, IPodcastShowProfile> = {};
  for (const sAcc of showMap.values()) {
    const epStats = showEpStats.get(sAcc.key) ?? {
      count: 0,
      completed: 0,
      inProgress: 0,
      abandoned: 0,
      alpha: BETA_PRIOR_ALPHA,
      beta: BETA_PRIOR_BETA,
    };

    const shortShare = totalShortHours > 0 ? sAcc.shortHours / totalShortHours : 0;
    const longShare = totalLongHours > 0 ? sAcc.longHours / totalLongHours : 0;
    const momentumRatio =
      longShare > 0.002 || shortShare > 0.008
        ? clampNumber((shortShare + 0.01) / (longShare + 0.01), 0.25, 5.0)
        : 1.0;

    // Top IDF-weighted terms for this show
    const showTerms = [...sAcc.termWeights.entries()]
      .map(([term, w]) => {
        const idf = topicVocabulary[term]?.idf ?? 1.0;
        return { term, score: Math.log1p(w) * idf };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 12);
    const maxST = showTerms[0]?.score ?? 1;

    // Shows listened to across many distinct days with single episodes per week lean fresh;
    // rapid multi-episode binges over few days lean evergreen back-catalog
    const epsPerDay = epStats.count / Math.max(1, sAcc.days.size);
    const freshnessAffinity = roundNum(clampNumber(1 - (epsPerDay - 0.8) / 2.5, 0.2, 0.9), 3);

    shows[sAcc.key] = {
      key: sAcc.key,
      name: sAcc.name,
      ...(sAcc.showUri ? { showUri: sAcc.showUri } : {}),
      shortHours: roundNum(sAcc.shortHours, 3),
      mediumHours: roundNum(sAcc.mediumHours, 3),
      longHours: roundNum(sAcc.longHours, 3),
      totalHours: roundNum(sAcc.totalHours, 3),
      decayedHours90d: roundNum(sAcc.decayedHours90d, 3),
      alpha: roundNum(epStats.alpha, 3),
      beta: roundNum(epStats.beta, 3),
      episodeCount: epStats.count,
      completedEpisodes: epStats.completed,
      inProgressEpisodes: epStats.inProgress,
      abandonedEpisodes: epStats.abandoned,
      sessionCount: sAcc.sessionCount,
      distinctDays: sAcc.days.size,
      firstPlayedMs: sAcc.firstPlayedMs,
      lastPlayedMs: sAcc.lastPlayedMs,
      typicalDurationMinutes: showTypicalMinMap.get(sAcc.key) ?? 38,
      momentumRatio: roundNum(momentumRatio, 3),
      hourlyProfile: smoothHourlyHistogram(sAcc.hourlyCounts, 1.8, 2.2),
      weekendShare: roundNum(sAcc.totalMass > 0 ? sAcc.weekendMass / sAcc.totalMass : globalWeekendShare, 4),
      topTerms: showTerms.map((t) => ({ term: t.term, weight: roundNum(t.score / maxST, 4) })),
      freshnessAffinity,
    };
  }

  // Build Show-to-Show Co-Listening Graph (5-day rolling window)
  const coW = new Map<string, Map<string, number>>();
  const coRaw = new Map<string, Map<string, number>>();
  const showDeg = new Map<string, number>();
  let totalPairMass = 0;

  for (let i = 0; i < showTimeline.length; i += 1) {
    const a = showTimeline[i]!;
    for (let j = i + 1; j < showTimeline.length; j += 1) {
      const b = showTimeline[j]!;
      const dt = b.timestampMs - a.timestampMs;
      if (dt > CO_WINDOW_MS) break;
      if (a.showKey === b.showKey) continue;

      const timeKernel = Math.exp(-dt / (2.5 * 86_400_000));
      const w = timeKernel * Math.sqrt(a.weight * b.weight);

      let aMap = coW.get(a.showKey);
      if (!aMap) {
        aMap = new Map();
        coW.set(a.showKey, aMap);
      }
      aMap.set(b.showKey, (aMap.get(b.showKey) ?? 0) + w);

      let bMap = coW.get(b.showKey);
      if (!bMap) {
        bMap = new Map();
        coW.set(b.showKey, bMap);
      }
      bMap.set(a.showKey, (bMap.get(a.showKey) ?? 0) + w);

      let aRaw = coRaw.get(a.showKey);
      if (!aRaw) {
        aRaw = new Map();
        coRaw.set(a.showKey, aRaw);
      }
      aRaw.set(b.showKey, (aRaw.get(b.showKey) ?? 0) + 1);

      let bRaw = coRaw.get(b.showKey);
      if (!bRaw) {
        bRaw = new Map();
        coRaw.set(b.showKey, bRaw);
      }
      bRaw.set(a.showKey, (bRaw.get(a.showKey) ?? 0) + 1);

      showDeg.set(a.showKey, (showDeg.get(a.showKey) ?? 0) + w);
      showDeg.set(b.showKey, (showDeg.get(b.showKey) ?? 0) + w);
      totalPairMass += 2 * w;
    }
  }

  const showGraph: Record<string, ISparseNeighbor[]> = {};
  if (totalPairMass > 0) {
    for (const [src, neighbors] of coW) {
      const degSrc = showDeg.get(src) ?? 0;
      if (degSrc <= 0) continue;
      const rawMap = coRaw.get(src);
      const list: ISparseNeighbor[] = [];
      for (const [dst, w] of neighbors) {
        const degDst = showDeg.get(dst) ?? 0;
        if (degDst <= 0) continue;
        const count = rawMap?.get(dst) ?? 1;
        const pmi = Math.max(0, Math.log((w * totalPairMass) / (degSrc * degDst)));
        const pmiNorm = pmi / (pmi + 2.0);
        const cosine = w / Math.sqrt(degSrc * degDst);
        const shrink = w / (w + 2.2);
        const sim = clampNumber(shrink * (0.55 * pmiNorm + 0.45 * cosine), 0, 1);
        if (sim >= 0.04) {
          list.push({ key: dst, weight: roundNum(sim, 4), count });
        }
      }
      if (list.length > 0) {
        list.sort((a, b) => b.weight - a.weight || b.count - a.count || a.key.localeCompare(b.key));
        showGraph[src] = list.slice(0, maxShowNeighbors);
      }
    }
  }

  // Retain top episode states (always keeping in_progress and recently played)
  allEpisodeStates.sort((a, b) => b.sortScore - a.sortScore || b.state.lastPlayedMs - a.state.lastPlayedMs);
  const keptEpisodes = allEpisodeStates.slice(0, maxEpisodes);
  const episodes: Record<string, IPodcastEpisodeState> = {};
  const canonicalEpisodeToUri: Record<string, string> = {};
  for (const item of keptEpisodes) {
    episodes[item.state.uri] = item.state;
    if (!canonicalEpisodeToUri[item.canonicalKey]) {
      canonicalEpisodeToUri[item.canonicalKey] = item.state.uri;
    }
  }

  return {
    totalInteractions: interactions.length,
    totalHours: roundNum(totalHoursAll, 2),
    uniqueShows: showMap.size,
    uniqueEpisodes: episodeMap.size,
    globalHourlyProfile,
    globalWeekendShare,
    typicalSessionMinutes,
    shows,
    episodes,
    canonicalEpisodeToUri,
    showGraph,
    topicVocabulary,
  };
}
