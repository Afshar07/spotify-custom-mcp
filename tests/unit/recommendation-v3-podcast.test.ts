import { describe, expect, it } from 'vitest';
import {
  buildEngineProfileV3,
  rankPodcastCandidates,
  type IPodcastCandidate,
  type IPodcastInteraction,
} from '../../src/recommendation/v3/index.js';

const DAY_MS = 86_400_000;
const BASE_MS = Date.parse('2026-09-01T19:00:00Z');

function makeSyntheticPodcastHistory(): IPodcastInteraction[] {
  const events: IPodcastInteraction[] = [];

  // Show 1: English Systems Engineering show — multi-session completed episodes + 1 in-progress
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

  // Multi-session completed episodes (3 x 15 min = 45 min, even though reasonEnd is logout, NOT trackdone!)
  addEpChunks('spotify:episode:sys1', 'Distributed Consensus Deep Dive', 'Systems Craft', 40, [15, 15, 15], 45, 19);
  addEpChunks('spotify:episode:sys2', 'TypeScript Compiler Internals', 'Systems Craft', 30, [20, 22], 44, 19);
  addEpChunks('spotify:episode:sys3', 'PostgreSQL Query Planner Tuning', 'Systems Craft', 20, [18, 22], 42, 19);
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

describe('V3 podcast multi-session tracking & adaptive ranker', () => {
  it('aggregates multi-session chunks accurately into completed, in_progress, and abandoned states', () => {
    const profile = buildEngineProfileV3([], makeSyntheticPodcastHistory(), {
      asOfMs: BASE_MS,
      timeZone: 'UTC',
    });

    expect(profile.podcast.episodes['spotify:episode:sys1']?.status).toBe('completed');
    expect(profile.podcast.episodes['spotify:episode:sys1']?.sessionCount).toBe(3);
    expect(profile.podcast.episodes['spotify:episode:sys_wip']?.status).toBe('in_progress');
    expect(profile.podcast.episodes['spotify:episode:abad1']?.status).toBe('abandoned');
    expect(profile.podcast.topicVocabulary['معماری'] || profile.podcast.topicVocabulary['distributed']).toBeDefined();
  });

  it('filters completed episodes, prioritizes in-progress episodes in resume mode, and penalizes abandoned shows', () => {
    const profile = buildEngineProfileV3([], makeSyntheticPodcastHistory(), {
      asOfMs: BASE_MS,
      timeZone: 'UTC',
    });

    const candidates: IPodcastCandidate[] = [
      {
        uri: 'spotify:episode:sys1', // completed in history
        title: 'Distributed Consensus Deep Dive',
        showName: 'Systems Craft',
        durationMs: 45 * 60_000,
        releaseDate: '2026-07-20',
      },
      {
        uri: 'spotify:episode:sys_wip', // in-progress (40% done)
        title: 'Kubernetes Networking Architecture',
        showName: 'Systems Craft',
        durationMs: 45 * 60_000,
        releaseDate: '2026-08-29',
        resumePositionMs: 18 * 60_000,
        fullyPlayed: false,
      },
      {
        uri: 'spotify:episode:gossip_new',
        title: 'Celebrity Gossip Weekly #5',
        showName: 'Gossip Hour',
        durationMs: 60 * 60_000,
        releaseDate: '2026-08-31',
      },
      {
        uri: 'spotify:episode:fa_new',
        title: 'معماری سیستم‌های توزیع‌شده',
        showName: 'رادیو مهندسی',
        durationMs: 40 * 60_000,
        releaseDate: '2026-08-30',
      },
    ];

    const res = rankPodcastCandidates(profile, {
      candidates,
      mode: 'resume',
      nowMs: BASE_MS + 3_600_000,
      excludeCompleted: true,
    });

    expect(res.filteredCompletedCount).toBe(1);
    expect(res.recommendations.map((r) => r.candidate.uri)).not.toContain('spotify:episode:sys1');
    expect(res.recommendations[0]!.candidate.uri).toBe('spotify:episode:sys_wip');
    expect(res.recommendations[0]!.bucket).toBe('resume');
    expect(res.recommendations[res.recommendations.length - 1]!.candidate.uri).toBe('spotify:episode:gossip_new');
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
      },
      {
        uri: 'spotify:episode:commute_dup_show',
        title: 'معماری کش و حافظه',
        showName: 'رادیو مهندسی',
        durationMs: 26 * 60_000,
        releaseDate: '2026-08-29',
      },
      {
        uri: 'spotify:episode:marathon',
        title: 'History of Cooking Part 1',
        showName: 'Kitchen Stories',
        durationMs: 135 * 60_000,
        releaseDate: '2026-08-28',
      },
      {
        uri: 'spotify:episode:en_fit',
        title: 'Distributed Database Architecture',
        showName: 'New Infra Pod',
        durationMs: 25 * 60_000,
        releaseDate: '2026-08-30',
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
    // maxPerShow: 1 prevents two episodes from the same show in top 3
    const persianShowCount = commuteRes.recommendations.filter(
      (r) => r.candidate.showName === 'رادیو مهندسی',
    ).length;
    expect(persianShowCount).toBe(1);
    // 135-minute cooking episode ranks last behind 25-minute relevant episodes
    const uris = commuteRes.recommendations.map((r) => r.candidate.uri);
    expect(uris.indexOf('spotify:episode:en_fit')).toBeLessThan(uris.indexOf('spotify:episode:marathon'));
  });
});
