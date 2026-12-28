import { describe, expect, it } from 'vitest';
import {
  buildEngineProfileV3,
  classifyEpisodeState,
  fetchPodcastCandidates,
  mergePodcastCandidate,
  normalizeShowKey,
  rankPodcastCandidates,
  resolveEpisodeProgress,
  verifyPodcastResumeCandidates,
  type IPodcastCandidate,
  type IPodcastCandidateFetcherClient,
  type IPodcastInteraction,
} from '../../src/recommendation/v3/index.js';
import { runTemporalEvaluation, type IExternalPodcastRanker } from '../../src/recommendation/v3/evaluate.js';
import { SpotifyApiError, SpotifyClient } from '../../src/spotify.js';
import { FakeSpotify, makeClient } from '../helpers/fake-spotify.js';

const DAY_MS = 86_400_000;
const BASE_MS = Date.parse('2026-09-01T19:00:00Z');

function makeSyntheticPodcastHistory(): IPodcastInteraction[] {
  const events: IPodcastInteraction[] = [];

  const addEpChunks = (
    uri: string,
    title: string,
    showName: string,
    dayOffset: number,
    chunksMin: number[],
    durationMin = 45,
    hourUtc = 19,
  ) => {
    let ts = BASE_MS - dayOffset * DAY_MS;
    const d = new Date(ts);
    d.setUTCHours(hourUtc, 0, 0, 0);
    ts = d.getTime();
    for (let i = 0; i < chunksMin.length; i += 1) {
      events.push({
        timestampMs: ts,
        uri,
        episodeTitle: title,
        showName,
        msPlayed: chunksMin[i]! * 60_000,
        durationMs: durationMin * 60_000,
        reasonStart: 'clickrow',
        reasonEnd: i === chunksMin.length - 1 ? 'logout' : 'endplay',
        source: 'archive',
      });
      ts += 4 * 3_600_000; // Next commute session 4h later
    }
  };

  // Multi-session heavily listened episodes (3 x 15 min = 45 min, historical estimate -> likely_completed, NOT authoritative Spotify completed)
  addEpChunks('spotify:episode:sys1', 'Distributed Consensus Deep Dive', 'Systems Craft', 40, [15, 15, 15], 45, 19);
  addEpChunks('spotify:episode:sys2', 'TypeScript Compiler Internals', 'Systems Craft', 30, [20, 22], 44, 19);
  addEpChunks('spotify:episode:sys3', 'PostgreSQL Query Planner Tuning', 'Systems Craft', 20, [18, 22], 42, 19);
  // Rewound episode: accumulated 52 min > 45 min duration
  addEpChunks('spotify:episode:sys_rewind', 'Rewound Episode', 'Systems Craft', 6, [26, 26], 45, 19);
  // In-progress episode (18 min of 45 min = 40% done, 27 min remaining)
  addEpChunks('spotify:episode:sys_wip', 'Kubernetes Networking Architecture', 'Systems Craft', 2, [18], 45, 19);

  // Show 2: Persian Tech / Software show — surging recently!
  addEpChunks('spotify:episode:fa1', 'معماری میکروسرویس و مقیاس‌پذیری', 'رادیو مهندسی', 8, [25, 20], 48, 19);
  addEpChunks('spotify:episode:fa2', 'طراحی پایگاه داده و کشینگ', 'رادیو مهندسی', 4, [22, 20], 45, 19);
  addEpChunks('spotify:episode:fa3', 'مهندسی نرم‌افزار و هوش مصنوعی', 'رادیو مهندسی', 1, [30], 35, 19);

  // Show 3: Frequently abandoned show (user bails after 90 seconds every time)
  for (let i = 1; i <= 4; i += 1) {
    events.push({
      timestampMs: BASE_MS - (15 + i * 3) * DAY_MS,
      uri: `spotify:episode:abad${i}`,
      episodeTitle: `Celebrity Gossip Weekly #${i}`,
      showName: 'Gossip Hour',
      msPlayed: 90_000,
      durationMs: 60 * 60_000,
      reasonEnd: 'endplay',
      source: 'archive',
    });
  }

  return events;
}

describe('V3 podcast multi-session tracking, authoritative Spotify playback state & adaptive ranker', () => {
  it('classifies historical listening conservatively as likely_completed (never authoritative completed) and detects rewinds', () => {
    const profile = buildEngineProfileV3([], makeSyntheticPodcastHistory(), {
      asOfMs: BASE_MS,
      timeZone: 'UTC',
    });

    // Historical listening never fabricates Spotify-authoritative 'completed'
    expect(profile.podcast.episodes['spotify:episode:sys1']?.status).toBe('likely_completed');
    expect(profile.podcast.episodes['spotify:episode:sys1']?.sessionCount).toBe(3);
    expect(profile.podcast.episodes['spotify:episode:sys_rewind']?.rewindSuspected).toBe(true);
    expect(profile.podcast.episodes['spotify:episode:sys_wip']?.status).toBe('in_progress');
    expect(profile.podcast.episodes['spotify:episode:abad1']?.status).toBe('abandoned');
    expect(profile.podcast.topicVocabulary['معماری'] || profile.podcast.topicVocabulary['distributed']).toBeDefined();

    // Unknown duration with 35 min listened stays in_progress (not falsely marked completed)
    const unknownDur = classifyEpisodeState(35 * 60_000, undefined, false, BASE_MS - DAY_MS, BASE_MS, 45);
    expect(unknownDur.status).toBe('in_progress');
  });

  it('treats live Spotify resume_point as authoritative (including 92% unfinished and rewound episodes)', () => {
    const profile = buildEngineProfileV3([], makeSyntheticPodcastHistory(), {
      asOfMs: BASE_MS,
      timeZone: 'UTC',
    });

    // 1. Live Spotify fullyPlayed=false at 92% progress MUST remain in_progress (never treated as completed)
    const almostDone: IPodcastCandidate = {
      uri: 'spotify:episode:almost_done',
      title: '92% Listened Episode',
      showName: 'Systems Craft',
      durationMs: 45 * 60_000,
      releaseDate: '2026-08-30',
      fullyPlayed: false,
      resumePositionMs: Math.round(45 * 60_000 * 0.92),
    };
    const almostState = resolveEpisodeProgress(almostDone, undefined);
    expect(almostState.status).toBe('in_progress');
    expect(almostState.progressSource).toBe('spotify_live');
    expect(almostState.verifiedWithSpotify).toBe(true);

    // 2. Rewind: history accumulated 52 min > 45 min duration, but Spotify says fullyPlayed=false at 12 min
    const rewoundCandidate: IPodcastCandidate = {
      uri: 'spotify:episode:sys_rewind',
      title: 'Rewound Episode',
      showName: 'Systems Craft',
      durationMs: 45 * 60_000,
      releaseDate: '2026-08-26',
      fullyPlayed: false,
      resumePositionMs: 12 * 60_000,
    };
    const rewoundState = resolveEpisodeProgress(
      rewoundCandidate,
      profile.podcast.episodes['spotify:episode:sys_rewind'],
    );
    expect(rewoundState.status).toBe('in_progress');
    expect(rewoundState.progressSource).toBe('spotify_live');
    expect(rewoundState.verifiedWithSpotify).toBe(true);
    expect(rewoundState.rewindDetected).toBe(true);
    expect(rewoundState.remainingMinutes).toBe(33);

    // 3. Live Spotify fullyPlayed=true is authoritative completed and filtered by excludeCompleted
    const spotifyFinished: IPodcastCandidate = {
      uri: 'spotify:episode:sys_wip', // history thought it was in_progress, Spotify says finished!
      title: 'Kubernetes Networking Architecture',
      showName: 'Systems Craft',
      durationMs: 45 * 60_000,
      releaseDate: '2026-08-29',
      fullyPlayed: true,
      resumePositionMs: 45 * 60_000,
    };
    const ranked = rankPodcastCandidates(profile, {
      candidates: [spotifyFinished, almostDone, rewoundCandidate],
      mode: 'resume',
      nowMs: BASE_MS + 3_600_000,
      excludeCompleted: true,
    });
    expect(ranked.filteredCompletedCount).toBe(1);
    expect(ranked.recommendations.map((r) => r.candidate.uri)).not.toContain('spotify:episode:sys_wip');
    expect(ranked.recommendations.map((r) => r.candidate.uri)).toContain('spotify:episode:almost_done');
    expect(ranked.recommendations.map((r) => r.candidate.uri)).toContain('spotify:episode:sys_rewind');
  });

  it('preserves uncertainty when Spotify resume_point is absent and enforces releaseRange filters strictly', () => {
    const profile = buildEngineProfileV3([], makeSyntheticPodcastHistory(), {
      asOfMs: BASE_MS,
      timeZone: 'UTC',
    });

    const candidates: IPodcastCandidate[] = [
      {
        uri: 'spotify:episode:sys1', // historically likely_completed, NO live resume_point
        title: 'Distributed Consensus Deep Dive',
        showName: 'Systems Craft',
        durationMs: 45 * 60_000,
        releaseDate: '2026-08-25',
      },
      {
        uri: 'spotify:episode:old_ep',
        title: 'Ancient Episode',
        showName: 'Systems Craft',
        durationMs: 30 * 60_000,
        releaseDate: '2026-06-01',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
      {
        uri: 'spotify:episode:undated_ep',
        title: 'Undated Episode',
        showName: 'Systems Craft',
        durationMs: 30 * 60_000,
        fullyPlayed: false,
        resumePositionMs: 0,
      },
      {
        uri: 'spotify:episode:fresh_ep',
        title: 'Fresh Systems Episode',
        showName: 'Systems Craft',
        durationMs: 30 * 60_000,
        releaseDate: '2026-08-28',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
    ];

    // With releaseRange: 'month', both old_ep and undated_ep are strictly excluded
    const monthRes = rankPodcastCandidates(profile, {
      candidates,
      mode: 'fresh',
      releaseRange: 'month',
      nowMs: BASE_MS + 3_600_000,
      excludeCompleted: true,
      excludeLikelyCompleted: false,
    });
    expect(monthRes.filteredReleaseRangeCount).toBe(2);
    expect(monthRes.filteredCompletedCount).toBe(0);
    // sys1 without live Spotify resume_point keeps likely_completed uncertainty (never authoritative completed)
    const sys1Rec = monthRes.recommendations.find((r) => r.candidate.uri === 'spotify:episode:sys1');
    expect(sys1Rec).toBeDefined();
    expect(sys1Rec!.episodeStatus).toBe('likely_completed');
    expect(sys1Rec!.verifiedWithSpotify).toBe(false);
    expect(sys1Rec!.progressSource).toBe('history_estimate');
    expect(monthRes.recommendations.map((r) => r.candidate.uri)).toContain('spotify:episode:fresh_ep');
    expect(monthRes.recommendations.map((r) => r.candidate.uri)).not.toContain('spotify:episode:old_ep');
    expect(monthRes.recommendations.map((r) => r.candidate.uri)).not.toContain('spotify:episode:undated_ep');
  });

  it('matches bilingual Persian/English topic queries and respects commute duration budgets and MMR show diversity', () => {
    const profile = buildEngineProfileV3([], makeSyntheticPodcastHistory(), {
      asOfMs: BASE_MS,
      timeZone: 'UTC',
    });

    const candidates: IPodcastCandidate[] = [
      {
        uri: 'spotify:episode:commute_fit',
        title: 'معماری پایگاه داده در مقیاس بزرگ',
        showName: 'رادیو مهندسی',
        durationMs: 24 * 60_000,
        releaseDate: '2026-08-28',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
      {
        uri: 'spotify:episode:commute_dup_show',
        title: 'معماری کش و حافظه',
        showName: 'رادیو مهندسی',
        durationMs: 26 * 60_000,
        releaseDate: '2026-08-29',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
      {
        uri: 'spotify:episode:marathon',
        title: 'History of Cooking Part 1',
        showName: 'Kitchen Stories',
        durationMs: 135 * 60_000,
        releaseDate: '2026-08-28',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
      {
        uri: 'spotify:episode:en_fit',
        title: 'Distributed Database Architecture',
        showName: 'New Infra Pod',
        durationMs: 25 * 60_000,
        releaseDate: '2026-08-30',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
    ];

    const commuteRes = rankPodcastCandidates(profile, {
      candidates,
      mode: 'commute',
      budgetMinutes: 25,
      topicQuery: 'معماری پایگاه داده',
      maxPerShow: 1,
      limit: 3,
      nowMs: BASE_MS + 3_600_000,
    });

    expect(commuteRes.recommendations[0]!.candidate.showName).toBe('رادیو مهندسی');
    const persianShowCount = commuteRes.recommendations.filter(
      (r) => r.candidate.showName === 'رادیو مهندسی',
    ).length;
    expect(persianShowCount).toBe(1);
    const uris = commuteRes.recommendations.map((r) => r.candidate.uri);
    expect(uris.indexOf('spotify:episode:en_fit')).toBeLessThan(uris.indexOf('spotify:episode:marathon'));
  });

  it('evaluates podcast show prediction without future show leakage, metadata leakage, or index-0 positional bias', () => {
    const splitMs = BASE_MS;
    const events: IPodcastInteraction[] = [];
    // Create 6 shows in train before splitMs
    const shows = ['Show A', 'Show B', 'Show C', 'Show D', 'Show E', 'Show F'];
    for (let s = 0; s < shows.length; s += 1) {
      for (let d = 5; d <= 25; d += 5) {
        events.push({
          timestampMs: splitMs - d * DAY_MS - s * 3_600_000,
          uri: `spotify:episode:train_${s}_${d}`,
          episodeTitle: `Train Ep ${s}-${d}`,
          showName: shows[s]!,
          msPlayed: (20 + s * 2) * 60_000,
          durationMs: 40 * 60_000,
          source: 'archive',
        });
      }
    }
    // Create 12 post-split test events across known shows + 2 events on an UNSEEN future show
    for (let i = 0; i < 12; i += 1) {
      const show = shows[i % shows.length]!;
      events.push({
        timestampMs: splitMs + (i + 1) * DAY_MS,
        uri: `spotify:episode:future_real_ep_${i}`,
        episodeTitle: `Secret Future Title ${i}`,
        showName: show,
        msPlayed: 15 * 60_000,
        durationMs: 37 * 60_000,
        source: 'observer',
      });
    }
    // Cold-start future show never seen in train
    events.push({
      timestampMs: splitMs + 20 * DAY_MS,
      uri: 'spotify:episode:brand_new_show_ep',
      episodeTitle: 'Brand New Show Ep',
      showName: 'Future Unseen Show',
      msPlayed: 20 * 60_000,
      durationMs: 40 * 60_000,
      source: 'observer',
    });

    // Spy ranker that checks candidate invariants AND picks index 0 naively (to prove no index-0 target bias)
    let sawFutureShow = false;
    let sawFutureEpisodeUriOrTitle = false;
    const indexZeroRanker: IExternalPodcastRanker = {
      name: 'Naive Index-0 Spy',
      rankShowLevel: ({ candidates }) => {
        for (const c of candidates) {
          if (c.showName === 'Future Unseen Show') sawFutureShow = true;
          if (c.uri.includes('future_real_ep') || c.title.includes('Secret Future Title')) {
            sawFutureEpisodeUriOrTitle = true;
          }
        }
        return candidates.map((c, idx) => ({
          uri: c.uri,
          showKey: normalizeShowKey(c.showName),
          score: candidates.length - idx,
        }));
      },
    };

    const report = runTemporalEvaluation([], events, {
      splitTimestampMs: splitMs,
      timeZone: 'UTC',
      buildExternalPodcastRankers: () => [indexZeroRanker],
    });

    expect(sawFutureShow).toBe(false);
    expect(sawFutureEpisodeUriOrTitle).toBe(false);
    expect(report.coverage.podcastShowLevel.taskType).toBe('offline_sampled_show_ranking');
    expect(report.coverage.podcastShowLevel.evaluatedEvents).toBe(12);
    expect(report.coverage.podcastShowLevel.coldStartUnseenShowEvents).toBe(1);
    expect(report.coverage.podcastShowLevel.evaluatedBySource.observer).toBe(12);

    // If the target were placed at index 0, indexZeroRanker would have MRR === 1.0!
    const spyMetrics = report.podcastShowLevel.find((m) => m.model === 'Naive Index-0 Spy');
    expect(spyMetrics).toBeDefined();
    expect(spyMetrics!.mrr).toBeLessThan(0.95);
    expect(spyMetrics!.missingCandidates).toBe(0);
    expect(report.compactProfileSize.withinWorkerLimit).toBe(true);
  });

  it('never returns an unverified historical in-progress episode as a resume recommendation (reproduced audit bug)', () => {
    const profile = buildEngineProfileV3([], makeSyntheticPodcastHistory(), {
      asOfMs: BASE_MS,
      timeZone: 'UTC',
    });

    // Exact reproduced case: 18/45 min historical listening (`sys_wip`), from saved_episodes with null resume_point
    const unverifiedSaved: IPodcastCandidate = {
      uri: 'spotify:episode:sys_wip',
      title: 'Kubernetes Networking Architecture',
      showName: 'Systems Craft',
      durationMs: 45 * 60_000,
      releaseDate: '2026-08-29',
      fullyPlayed: null,
      resumePositionMs: null,
      isSavedEpisode: true,
      source: 'saved_episodes',
    };

    const progress = resolveEpisodeProgress(
      unverifiedSaved,
      profile.podcast.episodes['spotify:episode:sys_wip'],
    );
    expect(progress.status).toBe('unknown');
    expect(progress.progressSource).toBe('unknown');
    expect(progress.verifiedWithSpotify).toBe(false);
    expect(progress.completionPercent).toBeNull();
    expect(progress.remainingMinutes).toBeNull();

    // In `resume` mode: unverified candidate MUST be omitted completely
    const resumeMode = rankPodcastCandidates(profile, {
      candidates: [unverifiedSaved],
      mode: 'resume',
      nowMs: BASE_MS + 3_600_000,
    });
    expect(resumeMode.recommendations).toHaveLength(0);
    expect(resumeMode.filteredUnverifiedResumeCount).toBe(1);

    // In `auto` mode: candidate may still rank by show affinity, but MUST NOT be bucket='resume' or fabricate 40%/27 min
    const autoMode = rankPodcastCandidates(profile, {
      candidates: [unverifiedSaved],
      mode: 'auto',
      nowMs: BASE_MS + 3_600_000,
    });
    expect(autoMode.recommendations).toHaveLength(1);
    const rec = autoMode.recommendations[0]!;
    expect(rec.bucket).not.toBe('resume');
    expect(rec.episodeStatus).toBe('unknown');
    expect(rec.progressSource).toBe('unknown');
    expect(rec.verifiedWithSpotify).toBe(false);
    expect(rec.completionPercent).toBeNull();
    expect(rec.remainingMinutes).toBeNull();
    expect(rec.breakdown.resumeUtility).toBe(0);
    expect(rec.primaryReason).not.toMatch(/resume|40%|27 min/i);
    expect(rec.reasons.join(' ')).not.toMatch(/resume|40%|27 min/i);
  });

  it('merges duplicate-source candidates with strict precedence for authoritative Spotify resume_point', () => {
    const savedWithoutResume: IPodcastCandidate = {
      uri: 'spotify:episode:dup1',
      title: 'Episode Dup',
      showName: 'Unknown Show',
      durationMs: 45 * 60_000,
      fullyPlayed: null,
      resumePositionMs: null,
      isSavedEpisode: true,
      source: 'saved_episodes',
    };
    const showWithLiveResume: IPodcastCandidate = {
      uri: 'spotify:episode:dup1',
      title: 'Episode Dup',
      showName: 'Systems Craft',
      showUri: 'spotify:show:sys1',
      durationMs: 45 * 60_000,
      fullyPlayed: false,
      resumePositionMs: 600_000,
      isSavedShow: true,
      source: 'saved_show',
    };
    const merged = mergePodcastCandidate(savedWithoutResume, showWithLiveResume);
    expect(merged.fullyPlayed).toBe(false);
    expect(merged.resumePositionMs).toBe(600_000);
    expect(merged.showName).toBe('Systems Craft');
    expect(merged.isSavedEpisode).toBe(true);
    expect(merged.isSavedShow).toBe(true);

    // Later source without resume_point NEVER clobbers an existing live resume_point
    const searchWithoutResume: IPodcastCandidate = {
      uri: 'spotify:episode:dup1',
      title: 'Episode Dup',
      showName: 'Systems Craft',
      fullyPlayed: null,
      resumePositionMs: null,
      source: 'search',
    };
    const keptLive = mergePodcastCandidate(merged, searchWithoutResume);
    expect(keptLive.fullyPlayed).toBe(false);
    expect(keptLive.resumePositionMs).toBe(600_000);

    // Direct live verification `fullyPlayed: true` overrides earlier `fullyPlayed: false`
    const liveFinished: IPodcastCandidate = {
      uri: 'spotify:episode:dup1',
      title: 'Episode Dup',
      showName: 'Systems Craft',
      fullyPlayed: true,
      resumePositionMs: 2_700_000,
      source: 'spotify_live_verified',
    };
    const finishedMerged = mergePodcastCandidate(keptLive, liveFinished);
    expect(finishedMerged.fullyPlayed).toBe(true);
    expect(finishedMerged.source).toBe('spotify_live_verified');
  });

  it('defaults podcast ranking to the 90-day decayed-show-hours baseline while keeping v3_adaptive opt-in', () => {
    const events: IPodcastInteraction[] = [];
    // Old Show: huge total hours (10h) from 270 days ago (decayed 90d = 10 * 0.5^3 = 1.25h)
    for (let i = 0; i < 10; i += 1) {
      events.push({
        timestampMs: BASE_MS - (270 + i) * DAY_MS,
        uri: `spotify:episode:old_${i}`,
        episodeTitle: `Old History Ep ${i}`,
        showName: 'Old Marathon Show',
        msPlayed: 60 * 60_000,
        durationMs: 60 * 60_000,
        source: 'archive',
      });
    }
    // Recent Show: fewer total hours (3h) from 5 days ago (decayed 90d ~ 2.89h > 1.25h)
    for (let i = 0; i < 3; i += 1) {
      events.push({
        timestampMs: BASE_MS - (5 + i) * DAY_MS,
        uri: `spotify:episode:rec_${i}`,
        episodeTitle: `Recent Tech Ep ${i}`,
        showName: 'Recent Weekly Show',
        msPlayed: 60 * 60_000,
        durationMs: 60 * 60_000,
        source: 'archive',
      });
    }

    const profile = buildEngineProfileV3([], events, { asOfMs: BASE_MS, timeZone: 'UTC' });
    const candidates: IPodcastCandidate[] = [
      {
        uri: 'spotify:episode:cand_old',
        title: 'Fresh Old Show Episode',
        showName: 'Old Marathon Show',
        durationMs: 45 * 60_000,
        releaseDate: '2026-08-30',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
      {
        uri: 'spotify:episode:cand_rec',
        title: 'Fresh Recent Show Episode',
        showName: 'Recent Weekly Show',
        durationMs: 45 * 60_000,
        releaseDate: '2026-08-30',
        fullyPlayed: false,
        resumePositionMs: 0,
      },
    ];

    const defaultRes = rankPodcastCandidates(profile, { candidates, nowMs: BASE_MS + DAY_MS });
    expect(defaultRes.rankingStrategy).toBe('decayed_show_hours_90d');
    expect(defaultRes.recommendations[0]!.candidate.showName).toBe('Recent Weekly Show');

    const optInRes = rankPodcastCandidates(profile, {
      candidates,
      rankingStrategy: 'v3_adaptive',
      nowMs: BASE_MS + DAY_MS,
    });
    expect(optInRes.rankingStrategy).toBe('v3_adaptive');
    expect(optInRes.recommendations).toHaveLength(2);
  });
});

interface ICallSpan {
  endpoint: string;
  start: number;
  end: number;
}

function countRttWaves(spans: readonly ICallSpan[]): number {
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  let waves = 0;
  let currentWaveEnd = -Infinity;
  for (const span of ordered) {
    if (span.start >= currentWaveEnd) {
      waves += 1;
      currentWaveEnd = span.end;
    }
  }
  return waves;
}

function makeValidEpisodeId(prefix: string, index: number): string {
  return `${prefix}${String(index).padStart(22 - prefix.length, '0')}`;
}

function buildDelayedPodcastMock(config: {
  showCount: number;
  searchVerifyCount: number;
  historicalVerifyCount: number;
  delayMs: number;
  perShowDelayMs?: (showIndex: number) => number;
  failShowIndices?: Map<number, Error>;
}) {
  const spans: ICallSpan[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  const stageInFlight = new Map<string, number>();
  const stagePeak = new Map<string, number>();
  const startedShowIds: string[] = [];
  const startedVerifyIds: string[] = [];

  const track = async <T>(
    stage: string,
    endpoint: string,
    delayMs: number,
    fn: () => T,
  ): Promise<T> => {
    const start = performance.now();
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const sCur = (stageInFlight.get(stage) ?? 0) + 1;
    stageInFlight.set(stage, sCur);
    stagePeak.set(stage, Math.max(stagePeak.get(stage) ?? 0, sCur));
    try {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return fn();
    } finally {
      const end = performance.now();
      inFlight -= 1;
      stageInFlight.set(stage, (stageInFlight.get(stage) ?? 1) - 1);
      spans.push({ endpoint, start, end });
    }
  };

  const events: IPodcastInteraction[] = [];
  for (let i = 0; i < config.historicalVerifyCount; i += 1) {
    const epId = makeValidEpisodeId('histep', i);
    events.push({
      timestampMs: BASE_MS - (i + 1) * DAY_MS,
      uri: `spotify:episode:${epId}`,
      episodeTitle: `Historical In-Progress ${i}`,
      showName: `Show ${i % Math.max(1, config.showCount)}`,
      msPlayed: 15 * 60_000,
      durationMs: 45 * 60_000,
      reasonEnd: 'logout',
      source: 'archive',
    });
  }
  const profile = buildEngineProfileV3([], events, { asOfMs: BASE_MS, timeZone: 'UTC' });

  const shows = Array.from({ length: config.showCount }, (_, i) => ({
    id: `show_${i}`,
    uri: `spotify:show:show_${i}`,
    name: `Show ${i}`,
  }));

  const searchEpisodes = Array.from({ length: config.searchVerifyCount }, (_, i) => {
    const epId = makeValidEpisodeId('srchep', i);
    return {
      id: epId,
      uri: `spotify:episode:${epId}`,
      name: `Search Result ${i}`,
      duration_ms: 40 * 60_000,
      release_date: '2026-08-28',
      show: { id: 'search_show', uri: 'spotify:show:search_show', name: 'Search Show' },
    };
  });

  const client: IPodcastCandidateFetcherClient = {
    getSavedEpisodes: () =>
      track('wave1', 'getSavedEpisodes', config.delayMs, () => ({
        href: '',
        limit: 30,
        offset: 0,
        total: 1,
        next: null,
        previous: null,
        items: [
          {
            episode: {
              id: makeValidEpisodeId('savedep', 0),
              uri: `spotify:episode:${makeValidEpisodeId('savedep', 0)}`,
              name: 'Saved Bookmark Episode',
              duration_ms: 35 * 60_000,
              release_date: '2026-08-29',
              show: shows[0] ?? { id: 'show_0', uri: 'spotify:show:show_0', name: 'Show 0' },
              resume_point: { fully_played: false, resume_position_ms: 0 },
            },
          },
        ],
      })),
    getSavedShows: () =>
      track('wave1', 'getSavedShows', config.delayMs, () => ({
        href: '',
        limit: 50,
        offset: 0,
        total: shows.length,
        next: null,
        previous: null,
        items: shows.map((show) => ({ show })),
      })),
    getShowEpisodes: (showId) => {
      const idx = Number(showId.replace('show_', ''));
      startedShowIds.push(showId);
      const delay = config.perShowDelayMs ? config.perShowDelayMs(idx) : config.delayMs;
      return track('show_episodes', `getShowEpisodes:${showId}`, delay, () => {
        const err = config.failShowIndices?.get(idx);
        if (err) throw err;
        const epId = makeValidEpisodeId('showep', idx);
        return {
          href: '',
          limit: 5,
          offset: 0,
          total: 1,
          next: null,
          previous: null,
          items: [
            {
              id: epId,
              uri: `spotify:episode:${epId}`,
              name: `Episode from Show ${idx}`,
              duration_ms: 42 * 60_000,
              release_date: '2026-08-30',
              resume_point: { fully_played: false, resume_position_ms: 0 },
            },
          ],
        };
      });
    },
    searchEpisodes: () =>
      track('wave1', 'searchEpisodes', config.delayMs, () => ({
        href: '',
        limit: 10,
        offset: 0,
        total: searchEpisodes.length,
        next: null,
        previous: null,
        items: searchEpisodes,
      })),
    getEpisode: (episodeId) => {
      const isVerify = episodeId.startsWith('histep');
      if (isVerify) startedVerifyIds.push(episodeId);
      return track(isVerify ? 'verify' : 'search_verify', `getEpisode:${episodeId}`, config.delayMs, () => ({
        id: episodeId,
        uri: `spotify:episode:${episodeId}`,
        name: `Verified ${episodeId}`,
        duration_ms: 45 * 60_000,
        release_date: '2026-08-27',
        show: { id: 'show_0', uri: 'spotify:show:show_0', name: 'Show 0' },
        resume_point: { fully_played: false, resume_position_ms: 15 * 60_000 },
      }));
    },
  };

  return {
    profile,
    client,
    spans,
    startedShowIds,
    startedVerifyIds,
    getPeakInFlight: () => peakInFlight,
    getStagePeak: (stage: string) => stagePeak.get(stage) ?? 0,
  };
}

describe('Bounded-parallel Spotify podcast fetch waves', () => {
  it('benchmark: hosted-scale (25 calls) and local-scale (44 calls) drop RTT waves to <=7 / <=12, and cap concurrency at 4', async () => {
    const delayMs = 15;

    // 1. Hosted-scale worst case: 3 Wave 1 + (10 shows + 4 search verify) Wave 2 + 8 verify Wave 3 = 25 calls
    const hostedSerial = buildDelayedPodcastMock({
      showCount: 10,
      searchVerifyCount: 4,
      historicalVerifyCount: 8,
      delayMs,
    });
    const hostedSerialStart = performance.now();
    // Serial baseline simulated via concurrency: 1 + sequential wave calls
    const serialSaved = await hostedSerial.client.getSavedEpisodes({ limit: 30 });
    const serialShows = await hostedSerial.client.getSavedShows({ limit: 20 });
    for (const row of serialShows.items) {
      await hostedSerial.client.getShowEpisodes(row.show!.id, { limit: 5 });
    }
    const serialSearch = await hostedSerial.client.searchEpisodes('systems', { limit: 10 });
    for (const ep of serialSearch.items) {
      await hostedSerial.client.getEpisode(ep!.id);
    }
    expect(serialSaved.items).toHaveLength(1);
    const serialMap = new Map<string, IPodcastCandidate>();
    await verifyPodcastResumeCandidates(serialMap, hostedSerial.profile, hostedSerial.client, {
      mode: 'auto',
      maxVerifyCalls: 8,
      maxHistoricalToVerify: 8,
      concurrency: 1,
    });
    const hostedSerialMs = performance.now() - hostedSerialStart;
    const hostedSerialWaves = countRttWaves(hostedSerial.spans);

    const hostedParallel = buildDelayedPodcastMock({
      showCount: 10,
      searchVerifyCount: 4,
      historicalVerifyCount: 8,
      delayMs,
    });
    const hostedParallelStart = performance.now();
    const hostedRes = await fetchPodcastCandidates(hostedParallel.profile, hostedParallel.client, {
      mode: 'auto',
      topicQuery: 'systems',
      maxShowsToScan: 10,
      episodesPerShow: 5,
      maxVerifyCalls: 8,
      maxHistoricalToVerify: 8,
    });
    const hostedParallelMs = performance.now() - hostedParallelStart;
    const hostedParallelWaves = countRttWaves(hostedParallel.spans);

    expect(hostedSerial.spans).toHaveLength(25);
    expect(hostedParallel.spans).toHaveLength(25);
    expect(hostedSerialWaves).toBe(25);
    expect(hostedParallelWaves).toBeLessThanOrEqual(7);
    expect(hostedParallel.getPeakInFlight()).toBe(4);
    console.info(`Hosted podcast fixture: ${hostedParallelMs.toFixed(1)} ms vs serial ${hostedSerialMs.toFixed(1)} ms`);
    expect(hostedRes.warnings).toHaveLength(0);

    // Regression assertions: every stage must execute concurrently (not sequentially)
    expect(hostedParallel.getStagePeak('wave1')).toBe(3);
    expect(hostedParallel.getStagePeak('show_episodes')).toBeGreaterThan(1);
    expect(hostedParallel.getStagePeak('show_episodes')).toBeLessThanOrEqual(4);
    expect(hostedParallel.getStagePeak('verify')).toBeGreaterThan(1);
    expect(hostedParallel.getStagePeak('verify')).toBeLessThanOrEqual(4);

    // 2. Local-scale worst case: 3 Wave 1 + (25 shows + 4 search verify) Wave 2 + 12 verify Wave 3 = 44 calls
    const localParallel = buildDelayedPodcastMock({
      showCount: 25,
      searchVerifyCount: 4,
      historicalVerifyCount: 12,
      delayMs: 10,
    });
    const localParallelStart = performance.now();
    await fetchPodcastCandidates(localParallel.profile, localParallel.client, {
      mode: 'auto',
      topicQuery: 'systems',
      maxShowsToScan: 25,
      episodesPerShow: 5,
      maxVerifyCalls: 12,
      maxHistoricalToVerify: 12,
    });
    const localParallelMs = performance.now() - localParallelStart;
    const localParallelWaves = countRttWaves(localParallel.spans);

    expect(localParallel.spans).toHaveLength(44);
    expect(localParallelWaves).toBeLessThanOrEqual(12);
    expect(localParallel.getPeakInFlight()).toBe(4);
    console.info(`Local podcast fixture: ${localParallelMs.toFixed(1)} ms vs simulated serial 440 ms`);
  });

  it('produces identical candidate order, ranking output, progressSource, and warnings regardless of async completion order', async () => {
    const failMap = new Map<number, Error>([
      [1, new Error('Temporary 502')],
      [4, new Error('Timeout')],
    ]);

    const serialMock = buildDelayedPodcastMock({
      showCount: 6,
      searchVerifyCount: 4,
      historicalVerifyCount: 4,
      delayMs: 5,
      failShowIndices: failMap,
    });
    const serialRes = await fetchPodcastCandidates(serialMock.profile, serialMock.client, {
      mode: 'auto',
      topicQuery: 'systems',
      maxShowsToScan: 6,
      episodesPerShow: 5,
      maxVerifyCalls: 4,
      maxHistoricalToVerify: 4,
      concurrency: 1,
    });

    // Reverse per-show delays so later shows finish before earlier shows
    const parallelMock = buildDelayedPodcastMock({
      showCount: 6,
      searchVerifyCount: 4,
      historicalVerifyCount: 4,
      delayMs: 5,
      perShowDelayMs: (idx) => (6 - idx) * 6,
      failShowIndices: failMap,
    });
    const parallelRes = await fetchPodcastCandidates(parallelMock.profile, parallelMock.client, {
      mode: 'auto',
      topicQuery: 'systems',
      maxShowsToScan: 6,
      episodesPerShow: 5,
      maxVerifyCalls: 4,
      maxHistoricalToVerify: 4,
      concurrency: 4,
    });

    expect(parallelRes.warnings).toEqual(serialRes.warnings);
    expect(parallelRes.warnings).toEqual([
      'Skipped show "Show 1": Temporary 502',
      'Skipped show "Show 4": Timeout',
    ]);
    expect(parallelRes.candidates).toEqual(serialRes.candidates);

    const serialRank = rankPodcastCandidates(serialMock.profile, {
      candidates: serialRes.candidates,
      mode: 'auto',
      nowMs: BASE_MS + DAY_MS,
    });
    const parallelRank = rankPodcastCandidates(parallelMock.profile, {
      candidates: parallelRes.candidates,
      mode: 'auto',
      nowMs: BASE_MS + DAY_MS,
    });
    expect(parallelRank).toEqual(serialRank);
  });

  it('stops starting new queued tasks within a wave after HTTP 429 SpotifyApiError while preserving partial results and deterministic warnings', async () => {
    const rateLimitError = new SpotifyApiError(429, 'Rate limited by Spotify. Retry after 5 seconds.', 5);
    const mock = buildDelayedPodcastMock({
      showCount: 10,
      searchVerifyCount: 0,
      historicalVerifyCount: 0,
      delayMs: 15,
      perShowDelayMs: (idx) => (idx === 1 ? 2 : 15),
      failShowIndices: new Map([[1, rateLimitError]]),
    });

    const res = await fetchPodcastCandidates(mock.profile, mock.client, {
      mode: 'auto',
      maxShowsToScan: 10,
      episodesPerShow: 5,
      maxVerifyCalls: 8,
      maxHistoricalToVerify: 0,
      concurrency: 4,
    });

    // Only the initial 4 in-flight shows should have been started; shows 4..9 must not be launched
    expect(mock.startedShowIds).toHaveLength(4);
    expect(mock.startedShowIds).toEqual(['show_0', 'show_1', 'show_2', 'show_3']);

    // Partial results from shows 0, 2, 3 (plus saved episode) are preserved
    const uris = res.candidates.map((c) => c.uri);
    expect(uris).toContain(`spotify:episode:${makeValidEpisodeId('showep', 0)}`);
    expect(uris).toContain(`spotify:episode:${makeValidEpisodeId('showep', 2)}`);
    expect(uris).toContain(`spotify:episode:${makeValidEpisodeId('showep', 3)}`);
    expect(uris).not.toContain(`spotify:episode:${makeValidEpisodeId('showep', 4)}`);

    // Deterministic per-item warnings recorded for failed show_1 and skipped shows 4..9
    expect(res.warnings).toEqual([
      `Skipped show "Show 1": ${rateLimitError.message}`,
      `Skipped show "Show 4": ${rateLimitError.message}`,
      `Skipped show "Show 5": ${rateLimitError.message}`,
      `Skipped show "Show 6": ${rateLimitError.message}`,
      `Skipped show "Show 7": ${rateLimitError.message}`,
      `Skipped show "Show 8": ${rateLimitError.message}`,
      `Skipped show "Show 9": ${rateLimitError.message}`,
      'Spotify rate limit reached; deferred remaining playback verification.',
    ]);
  });

  it('does not launch later fetch waves after an exhausted Spotify 429', async () => {
    const error = new SpotifyApiError(429, 'Rate limited by Spotify.', 5);
    for (const stage of ['wave1', 'wave2']) {
      const mock = buildDelayedPodcastMock({
        showCount: 10, searchVerifyCount: 0, historicalVerifyCount: 3, delayMs: 5,
        perShowDelayMs: (idx) => idx === 1 ? 1 : 5,
        failShowIndices: stage === 'wave2' ? new Map([[1, error]]) : undefined,
      });
      if (stage === 'wave1') mock.client.getSavedEpisodes = async () => { throw error; };
      const result = await fetchPodcastCandidates(mock.profile, mock.client, {
        mode: 'auto', maxShowsToScan: 10, episodesPerShow: 5,
        maxVerifyCalls: 8, maxHistoricalToVerify: 3, concurrency: 4,
      });
      expect(mock.startedShowIds).toHaveLength(stage === 'wave1' ? 0 : 4);
      expect(mock.startedVerifyIds).toHaveLength(0);
      expect(result.verifyResult.unverifiedHistoricalOmitted).toBe(3);
      expect(result.warnings).toContain('Spotify rate limit reached; deferred remaining playback verification.');
    }
  });

  it('deduplicates concurrent SpotifyClient.getAccessToken calls across 3 Wave 1 requests on a cold client (both OAuth and tokenProvider)', async () => {
    // 1. OAuth refresh flow on cold client
    const fake = new FakeSpotify()
      .on('GET', '/me/episodes', { href: '', limit: 30, offset: 0, total: 0, next: null, previous: null, items: [] })
      .on('GET', '/me/shows', { href: '', limit: 24, offset: 0, total: 0, next: null, previous: null, items: [] })
      .on('GET', '/search', { episodes: { href: '', limit: 10, offset: 0, total: 0, next: null, previous: null, items: [] } });

    const delayedFetch: typeof fetch = async (input, init) => {
      if (new URL(String(input)).hostname === 'accounts.spotify.com') {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return fake.fetch(input, init);
    };

    const oauthClient = makeClient(fake, { fetch: delayedFetch });
    await Promise.all([
      oauthClient.getSavedEpisodes({ limit: 30 }),
      oauthClient.getSavedShows({ limit: 24 }),
      oauthClient.searchEpisodes('systems', { limit: 10 }),
    ]);
    expect(fake.tokenRequests).toBe(1);

    // 2. Hosted Worker tokenProvider flow on cold client (ensures single reserve() call)
    let providerCalls = 0;
    const hostedClient = new SpotifyClient(
      {
        clientId: 'hosted-client',
        clientSecret: '',
        refreshToken: '',
        redirectUri: 'https://example.workers.dev/callback',
      },
      {
        fetch: fake.fetch,
        sleep: async () => undefined,
        tokenProvider: {
          getAccessToken: async () => {
            providerCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 20));
            return {
              accessToken: `hosted-token-${providerCalls}`,
              expiresInSeconds: 3600,
              scopes: ['user-library-read', 'user-read-playback-position'],
            };
          },
        },
      },
    );

    await Promise.all([
      hostedClient.getSavedEpisodes({ limit: 30 }),
      hostedClient.getSavedShows({ limit: 24 }),
      hostedClient.searchEpisodes('systems', { limit: 10 }),
    ]);
    expect(providerCalls).toBe(1);
  });
});
