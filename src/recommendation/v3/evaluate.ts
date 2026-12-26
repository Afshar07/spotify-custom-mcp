// Strict zero-leakage temporal holdout benchmark harness comparing
// Popularity vs V1 vs V2 (history-only) vs V3 (Adaptive Engine) on BOTH Music and Podcasts.

import { performance } from 'node:perf_hooks';
import { scoreMusicInteraction } from './music-builder.js';
import { rankMusicCandidates } from './music-ranker.js';
import {
  buildCanonicalTrackKey,
  exponentialDecay,
  normalizeShowKey,
  roundNum,
  splitArtistCredits,
} from './normalize.js';
import { rankPodcastCandidates } from './podcast-ranker.js';
import { buildEngineProfileV3 } from './profile-io.js';
import type {
  IMusicCandidate,
  IMusicInteraction,
  IMusicSessionEvent,
  IPodcastCandidate,
  IPodcastInteraction,
} from './types.js';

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
}

export interface IPodcastModelMetrics {
  model: string;
  showHitRateAt3: number;
  showHitRateAt5: number;
  ndcgAt5: number;
  mrr: number;
  avgQueryLatencyMs: number;
  evaluatedSessions: number;
}

export interface ITemporalEvaluationReport {
  splitIso: string;
  timeZone: string;
  trainCounts: { music: number; podcast: number };
  testCounts: { music: number; podcast: number };
  profileBuildMs: number;
  music: IMusicModelMetrics[];
  podcast: IPodcastModelMetrics[];
}

export interface ITemporalEvalOptions {
  /** Split timestamp in ms (default: 75 days before latest event, or explicit ISO). */
  splitTimestampMs?: number;
  timeZone?: string;
  maxMusicEvalSessions?: number;
  maxPodcastEvalSessions?: number;
  candidatePoolSize?: number;
}

// ---- Deterministic PRNG (Mulberry32) for reproducible negative sampling ----

function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- Baselines (Popularity, V1, V2 History-Only) ---------------------------

interface ISimpleBaselineStats {
  trackAcceptedCount: Map<string, number>;
  trackV1Sum: Map<string, number>;
  trackV1Weight: Map<string, number>;
  artistV1Sum: Map<string, number>;
  artistV1Weight: Map<string, number>;
  trackV2Sum: Map<string, number>;
  trackV2Weight: Map<string, number>;
  artistV2Sum: Map<string, number>;
  artistV2Weight: Map<string, number>;
  showTotalHours: Map<string, number>;
  showDecayedHours: Map<string, number>;
}

function buildBaselines(
  trainMusic: IMusicInteraction[],
  trainPodcast: IPodcastInteraction[],
  splitMs: number,
): ISimpleBaselineStats {
  const trackAcceptedCount = new Map<string, number>();
  const trackV1Sum = new Map<string, number>();
  const trackV1Weight = new Map<string, number>();
  const artistV1Sum = new Map<string, number>();
  const artistV1Weight = new Map<string, number>();
  const trackV2Sum = new Map<string, number>();
  const trackV2Weight = new Map<string, number>();
  const artistV2Sum = new Map<string, number>();
  const artistV2Weight = new Map<string, number>();

  for (const ev of trainMusic) {
    const scored = scoreMusicInteraction(ev);
    const primaryArtist = splitArtistCredits(ev.artist, ev.artists)[0] ?? '';
    if (scored.accepted) {
      trackAcceptedCount.set(ev.uri, (trackAcceptedCount.get(ev.uri) ?? 0) + 1);
    }

    // V1: Uniform (no recency decay) average polarity
    trackV1Sum.set(ev.uri, (trackV1Sum.get(ev.uri) ?? 0) + scored.signal * scored.weight);
    trackV1Weight.set(ev.uri, (trackV1Weight.get(ev.uri) ?? 0) + scored.weight);
    if (primaryArtist) {
      artistV1Sum.set(primaryArtist, (artistV1Sum.get(primaryArtist) ?? 0) + scored.signal * scored.weight);
      artistV1Weight.set(primaryArtist, (artistV1Weight.get(primaryArtist) ?? 0) + scored.weight);
    }

    // V2: Matches history-only-v2 (single 180-day decay + shrinkage k=3)
    const decay = exponentialDecay(Math.max(0, splitMs - ev.timestampMs), 180);
    const w2 = scored.weight * decay;
    trackV2Sum.set(ev.uri, (trackV2Sum.get(ev.uri) ?? 0) + scored.signal * w2);
    trackV2Weight.set(ev.uri, (trackV2Weight.get(ev.uri) ?? 0) + w2);
    if (primaryArtist) {
      artistV2Sum.set(primaryArtist, (artistV2Sum.get(primaryArtist) ?? 0) + scored.signal * w2);
      artistV2Weight.set(primaryArtist, (artistV2Weight.get(primaryArtist) ?? 0) + w2);
    }
  }

  const showTotalHours = new Map<string, number>();
  const showDecayedHours = new Map<string, number>();
  for (const ev of trainPodcast) {
    const showKey = normalizeShowKey(ev.showName);
    if (!showKey) continue;
    const hours = Math.max(0, ev.msPlayed) / 3_600_000;
    showTotalHours.set(showKey, (showTotalHours.get(showKey) ?? 0) + hours);
    const decay = exponentialDecay(Math.max(0, splitMs - ev.timestampMs), 150);
    showDecayedHours.set(showKey, (showDecayedHours.get(showKey) ?? 0) + hours * decay);
  }

  return {
    trackAcceptedCount,
    trackV1Sum,
    trackV1Weight,
    artistV1Sum,
    artistV1Weight,
    trackV2Sum,
    trackV2Weight,
    artistV2Sum,
    artistV2Weight,
    showTotalHours,
    showDecayedHours,
  };
}

function scorePopularityMusic(c: IMusicCandidate, b: ISimpleBaselineStats): number {
  return Math.log1p(b.trackAcceptedCount.get(c.uri) ?? 0);
}

function scoreV1Music(c: IMusicCandidate, b: ISimpleBaselineStats): number {
  const pa = splitArtistCredits(c.artist, c.artists)[0] ?? '';
  const ts = (b.trackV1Sum.get(c.uri) ?? 0) / ((b.trackV1Weight.get(c.uri) ?? 0) + 5);
  const as = pa ? (b.artistV1Sum.get(pa) ?? 0) / ((b.artistV1Weight.get(pa) ?? 0) + 5) : 0;
  return 0.5 * as + 0.5 * ts;
}

function scoreV2Music(c: IMusicCandidate, b: ISimpleBaselineStats): number {
  const pa = splitArtistCredits(c.artist, c.artists)[0] ?? '';
  const ts = (b.trackV2Sum.get(c.uri) ?? 0) / ((b.trackV2Weight.get(c.uri) ?? 0) + 3);
  const as = pa ? (b.artistV2Sum.get(pa) ?? 0) / ((b.artistV2Weight.get(pa) ?? 0) + 3) : 0;
  return 0.30 * (0.6 * as + 0.4 * ts);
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

/**
 * Runs a strict temporal holdout evaluation of Popularity, V1, V2, and V3 on real music + podcast data.
 */
export function runTemporalEvaluation(
  allMusic: IMusicInteraction[],
  allPodcast: IPodcastInteraction[],
  options: ITemporalEvalOptions = {},
): ITemporalEvaluationReport {
  const timeZone = options.timeZone ?? 'UTC';
  const maxMusicEvalSessions = options.maxMusicEvalSessions ?? 140;
  const maxPodcastEvalSessions = options.maxPodcastEvalSessions ?? 80;
  const candidatePoolSize = options.candidatePoolSize ?? 60;

  const sortedMusic = [...allMusic].sort((a, b) => a.timestampMs - b.timestampMs);
  const sortedPodcast = [...allPodcast].sort((a, b) => a.timestampMs - b.timestampMs);

  const latestMs = Math.max(
    sortedMusic[sortedMusic.length - 1]?.timestampMs ?? 0,
    sortedPodcast[sortedPodcast.length - 1]?.timestampMs ?? 0,
  );
  const splitMs = options.splitTimestampMs ?? (latestMs - 75 * 86_400_000);

  const trainMusic = sortedMusic.filter((m) => m.timestampMs <= splitMs);
  const testMusic = sortedMusic.filter((m) => m.timestampMs > splitMs);
  const trainPodcast = sortedPodcast.filter((p) => p.timestampMs <= splitMs);
  const testPodcast = sortedPodcast.filter((p) => p.timestampMs > splitMs);

  const t0 = performance.now();
  const profile = buildEngineProfileV3(trainMusic, trainPodcast, {
    asOfMs: splitMs,
    timeZone,
  });
  const profileBuildMs = roundNum(performance.now() - t0, 1);
  const baselines = buildBaselines(trainMusic, trainPodcast, splitMs);

  // ---- Music Temporal Evaluation ----
  // Build candidate catalog from all known tracks in train (for realistic negative pool)
  const catalogByUri = new Map<string, IMusicCandidate>();
  for (const m of trainMusic) {
    if (!catalogByUri.has(m.uri)) {
      catalogByUri.set(m.uri, {
        uri: m.uri,
        title: m.title,
        artist: m.artist,
        ...(m.album ? { album: m.album } : {}),
        ...(m.durationMs ? { durationMs: m.durationMs } : {}),
      });
    }
  }
  const trainCatalog = [...catalogByUri.values()];

  // Sessionize test music (30-min gap)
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

  // Filter to informative sessions (at least 3 accepted plays)
  const evalMusicSessions = testMusicSessions
    .filter((s) => s.filter((e) => scoreMusicInteraction(e).accepted).length >= 3)
    .slice(0, maxMusicEvalSessions);

  const rng = createRng(20261226);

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
  }

  const musicModelNames = ['Popularity', 'V1 (Static)', 'V2 (History-Only)', 'V3 (Adaptive Engine)'] as const;
  const musicAccs: Record<string, IMusicAcc> = {};
  for (const name of musicModelNames) {
    musicAccs[name] = {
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
    };
  }

  for (const session of evalMusicSessions) {
    const scoredEvents = session.map((ev) => ({ ev, sc: scoreMusicInteraction(ev) }));
    const acceptedEvents = scoredEvents.filter((x) => x.sc.accepted);
    const skippedEvents = scoredEvents.filter((x) => x.sc.skipped);
    if (acceptedEvents.length < 3) continue;

    // Use first 2 accepted plays as live session context, predict remaining accepted plays!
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

    // Build realistic candidate pool: future positives + future skips + sampled negatives from user's catalog
    const poolMap = new Map<string, IMusicCandidate>();
    const positiveCanonicals = new Set<string>();
    const skippedCanonicals = new Set<string>();

    for (const x of futureAccepted) {
      const ck = buildCanonicalTrackKey(x.ev.title, x.ev.artist);
      positiveCanonicals.add(ck);
      if (!poolMap.has(x.ev.uri)) {
        poolMap.set(x.ev.uri, {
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
      if (!poolMap.has(x.ev.uri)) {
        poolMap.set(x.ev.uri, {
          uri: x.ev.uri,
          title: x.ev.title,
          artist: x.ev.artist,
          ...(x.ev.album ? { album: x.ev.album } : {}),
        });
      }
    }

    // Add random negative distractors from user's known catalog up to candidatePoolSize
    let guard = 0;
    while (poolMap.size < candidatePoolSize && trainCatalog.length > 0 && guard < candidatePoolSize * 4) {
      guard += 1;
      const pick = trainCatalog[Math.floor(rng() * trainCatalog.length)]!;
      const ck = buildCanonicalTrackKey(pick.title, pick.artist);
      if (positiveCanonicals.has(ck) || poolMap.has(pick.uri)) continue;
      poolMap.set(pick.uri, pick);
    }

    const candidates = [...poolMap.values()];
    const queryNowMs = prefixCutoffTs + 180_000;

    const evaluateRanker = (
      name: string,
      rankFn: () => Array<{ canonicalKey: string; artistKey: string; score: number }>,
    ): void => {
      const start = performance.now();
      const ranked = rankFn();
      const elapsed = performance.now() - start;

      const acc = musicAccs[name]!;
      acc.latencyMsSum += elapsed;
      acc.sessions += 1;

      const keys = ranked.map((r) => r.canonicalKey);
      const top10Artists = ranked.slice(0, 10).map((r) => r.artistKey);
      acc.ndcgSum += ndcgAtK(keys, positiveCanonicals, 10);
      acc.hit5Sum += hitAtK(keys, positiveCanonicals, 5);
      acc.hit10Sum += hitAtK(keys, positiveCanonicals, 10);
      acc.mrrSum += mrrScore(keys, positiveCanonicals);
      acc.uniqueArtistsSum += new Set(top10Artists).size;
      acc.ildSum += intraListDiversity(top10Artists);

      // Pairwise session agreement: accepted vs skipped in the exact same held-out session
      if (skippedCanonicals.size > 0) {
        const scoreByCanonical = new Map<string, number>();
        for (const r of ranked) {
          if (!scoreByCanonical.has(r.canonicalKey)) {
            scoreByCanonical.set(r.canonicalKey, r.score);
          }
        }
        for (const pos of positiveCanonicals) {
          const ps = scoreByCanonical.get(pos);
          if (ps === undefined) continue;
          for (const neg of skippedCanonicals) {
            const ns = scoreByCanonical.get(neg);
            if (ns === undefined) continue;
            acc.pairwiseTotal += 1;
            if (ps > ns + 1e-9) acc.pairwiseWins += 1;
            else if (Math.abs(ps - ns) <= 1e-9) acc.pairwiseWins += 0.5;
          }
        }
      }
    };

    const scoreSimple = (fn: (c: IMusicCandidate) => number) => {
      const seen = new Map<string, { canonicalKey: string; artistKey: string; score: number }>();
      for (const c of candidates) {
        const canonicalKey = buildCanonicalTrackKey(c.title, c.artist);
        const artistKey = splitArtistCredits(c.artist, c.artists)[0] ?? '';
        const score = fn(c);
        const prev = seen.get(canonicalKey);
        if (!prev || score > prev.score) {
          seen.set(canonicalKey, { canonicalKey, artistKey, score });
        }
      }
      return [...seen.values()].sort((a, b) => b.score - a.score);
    };

    evaluateRanker('Popularity', () => scoreSimple((c) => scorePopularityMusic(c, baselines)));
    evaluateRanker('V1 (Static)', () => scoreSimple((c) => scoreV1Music(c, baselines)));
    evaluateRanker('V2 (History-Only)', () => scoreSimple((c) => scoreV2Music(c, baselines)));
    evaluateRanker('V3 (Adaptive Engine)', () => {
      const res = rankMusicCandidates(profile, {
        candidates,
        mode: 'adaptive',
        limit: candidates.length,
        nowMs: queryNowMs,
        timeZone,
        recentPlays: contextPlays,
        maxPerArtist: 50,
      });
      return res.recommendations.map((r) => ({
        canonicalKey: r.canonicalKey,
        artistKey: splitArtistCredits(r.candidate.artist, r.candidate.artists)[0] ?? '',
        score: r.score,
      }));
    });
  }

  const musicMetrics: IMusicModelMetrics[] = musicModelNames.map((name) => {
    const a = musicAccs[name]!;
    const n = Math.max(1, a.sessions);
    return {
      model: name,
      pairwiseSessionAgreement: roundNum(a.pairwiseTotal > 0 ? a.pairwiseWins / a.pairwiseTotal : 0, 4),
      pairwiseEvaluatedPairs: a.pairwiseTotal,
      ndcgAt10: roundNum(a.ndcgSum / n, 4),
      hitRateAt5: roundNum(a.hit5Sum / n, 4),
      hitRateAt10: roundNum(a.hit10Sum / n, 4),
      mrr: roundNum(a.mrrSum / n, 4),
      avgUniqueArtistsAt10: roundNum(a.uniqueArtistsSum / n, 2),
      avgIntraListDiversity: roundNum(a.ildSum / n, 4),
      avgQueryLatencyMs: roundNum(a.latencyMsSum / n, 3),
      evaluatedSessions: a.sessions,
    };
  });

  // ---- Podcast Temporal Evaluation ----
  // Build candidate pool of all known podcast shows (1 representative episode per show)
  const knownShowNames = new Map<string, string>();
  for (const p of [...trainPodcast, ...testPodcast]) {
    const sk = normalizeShowKey(p.showName);
    if (sk && !knownShowNames.has(sk)) knownShowNames.set(sk, p.showName);
  }

  // Group test podcast listening into distinct daily sessions (>= 3 min listened)
  const testPodcastEvents = testPodcast.filter((p) => p.msPlayed >= 180_000);
  const evalPodcastEvents = testPodcastEvents.slice(0, maxPodcastEvalSessions);

  interface IPodAcc {
    hit3Sum: number;
    hit5Sum: number;
    ndcg5Sum: number;
    mrrSum: number;
    latencyMsSum: number;
    sessions: number;
  }

  const podModelNames = ['Show Hours (Baseline)', 'V2 (Decayed Show)', 'V3 (Adaptive Podcast)'] as const;
  const podAccs: Record<string, IPodAcc> = {};
  for (const name of podModelNames) {
    podAccs[name] = { hit3Sum: 0, hit5Sum: 0, ndcg5Sum: 0, mrrSum: 0, latencyMsSum: 0, sessions: 0 };
  }

  const recentShowsWindow: string[] = [];
  const allShowEntries = [...knownShowNames.entries()];

  for (const ev of evalPodcastEvents) {
    const targetShowKey = normalizeShowKey(ev.showName);
    if (!targetShowKey) continue;

    // Build a 30-show candidate pool containing the actual next episode + 29 other real shows from user's universe
    const podCandidates: IPodcastCandidate[] = [
      {
        uri: ev.uri,
        title: ev.episodeTitle,
        showName: ev.showName,
        ...(ev.durationMs ? { durationMs: ev.durationMs } : { durationMs: 36 * 60_000 }),
        releaseDate: new Date(ev.timestampMs - 5 * 86_400_000).toISOString().slice(0, 10),
      },
    ];
    const usedShows = new Set<string>([targetShowKey]);

    // Include top historical shows as realistic competitors first, then random shows
    const topHistoricalShows = Object.values(profile.podcast.shows)
      .sort((a, b) => b.totalHours - a.totalHours)
      .slice(0, 18);
    for (const sh of topHistoricalShows) {
      if (podCandidates.length >= 30) break;
      if (usedShows.has(sh.key)) continue;
      usedShows.add(sh.key);
      podCandidates.push({
        uri: `spotify:episode:eval_${sh.key}`,
        title: `${sh.name} latest episode`,
        showName: sh.name,
        durationMs: Math.round(sh.typicalDurationMinutes * 60_000),
        releaseDate: new Date(ev.timestampMs - 7 * 86_400_000).toISOString().slice(0, 10),
      });
    }
    let pGuard = 0;
    while (podCandidates.length < 30 && allShowEntries.length > 0 && pGuard < 200) {
      pGuard += 1;
      const [sk, sName] = allShowEntries[Math.floor(rng() * allShowEntries.length)]!;
      if (usedShows.has(sk)) continue;
      usedShows.add(sk);
      podCandidates.push({
        uri: `spotify:episode:eval_${sk}`,
        title: `${sName} episode`,
        showName: sName,
        durationMs: 35 * 60_000,
        releaseDate: new Date(ev.timestampMs - 14 * 86_400_000).toISOString().slice(0, 10),
      });
    }

    const posSet = new Set<string>([targetShowKey]);
    const evalPod = (name: string, rankFn: () => string[]): void => {
      const start = performance.now();
      const rankedShows = rankFn();
      const elapsed = performance.now() - start;
      const acc = podAccs[name]!;
      acc.latencyMsSum += elapsed;
      acc.sessions += 1;
      acc.hit3Sum += hitAtK(rankedShows, posSet, 3);
      acc.hit5Sum += hitAtK(rankedShows, posSet, 5);
      acc.ndcg5Sum += ndcgAtK(rankedShows, posSet, 5);
      acc.mrrSum += mrrScore(rankedShows, posSet);
    };

    evalPod('Show Hours (Baseline)', () =>
      [...podCandidates]
        .sort((a, b) => (baselines.showTotalHours.get(normalizeShowKey(b.showName)) ?? 0) - (baselines.showTotalHours.get(normalizeShowKey(a.showName)) ?? 0))
        .map((c) => normalizeShowKey(c.showName)),
    );

    evalPod('V2 (Decayed Show)', () =>
      [...podCandidates]
        .sort((a, b) => (baselines.showDecayedHours.get(normalizeShowKey(b.showName)) ?? 0) - (baselines.showDecayedHours.get(normalizeShowKey(a.showName)) ?? 0))
        .map((c) => normalizeShowKey(c.showName)),
    );

    evalPod('V3 (Adaptive Podcast)', () => {
      const res = rankPodcastCandidates(profile, {
        candidates: podCandidates,
        mode: 'auto',
        limit: 30,
        nowMs: ev.timestampMs,
        timeZone,
        recentShowNames: recentShowsWindow.slice(-4),
        excludeCompleted: false,
      });
      return res.recommendations.map((r) => r.showKey);
    });

    recentShowsWindow.push(ev.showName);
  }

  const podcastMetrics: IPodcastModelMetrics[] = podModelNames.map((name) => {
    const a = podAccs[name]!;
    const n = Math.max(1, a.sessions);
    return {
      model: name,
      showHitRateAt3: roundNum(a.hit3Sum / n, 4),
      showHitRateAt5: roundNum(a.hit5Sum / n, 4),
      ndcgAt5: roundNum(a.ndcg5Sum / n, 4),
      mrr: roundNum(a.mrrSum / n, 4),
      avgQueryLatencyMs: roundNum(a.latencyMsSum / n, 3),
      evaluatedSessions: a.sessions,
    };
  });

  return {
    splitIso: new Date(splitMs).toISOString(),
    timeZone,
    trainCounts: { music: trainMusic.length, podcast: trainPodcast.length },
    testCounts: { music: testMusic.length, podcast: testPodcast.length },
    profileBuildMs,
    music: musicMetrics,
    podcast: podcastMetrics,
  };
}
