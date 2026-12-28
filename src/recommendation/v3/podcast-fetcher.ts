// Shared bounded-parallel podcast candidate fetcher for both local MCP (`src/tools/recommendations.ts`)
// and hosted Cloudflare Worker (`worker/engine-v3.ts`).
// Zero Node-only imports so Cloudflare Workers and local Node execute identical fetch waves.

import type {
  IGetShowEpisodesOptions,
  ISearchPodcastOptions,
  ISpotifyEpisode,
  ISpotifySavedEpisode,
  ISpotifySavedShow,
  ISpotifyShow,
} from '../../models/podcast.js';
import type { IPageOptions, ISpotifyPaging } from '../../models/spotify.js';
import { DEFAULT_PODCAST_FETCH_CONCURRENCY, isSpotifyRateLimitError, runBoundedWave, type TBoundedWaveTaskResult } from './concurrency.js';
import {
  mergePodcastCandidate,
  verifyPodcastResumeCandidates,
  type IVerifyPodcastResumeResult,
} from './podcast-ranker.js';
import type {
  IEngineProfileV3,
  IPodcastCandidate,
  TPodcastRecommendationMode,
} from './types.js';

export interface IPodcastCandidateFetcherClient {
  getSavedEpisodes(options?: IPageOptions): Promise<ISpotifyPaging<ISpotifySavedEpisode>>;
  getSavedShows(options?: IPageOptions): Promise<ISpotifyPaging<ISpotifySavedShow>>;
  getShowEpisodes(
    showId: string,
    options?: IGetShowEpisodesOptions,
  ): Promise<ISpotifyPaging<ISpotifyEpisode | null>>;
  searchEpisodes(
    query: string,
    options?: ISearchPodcastOptions,
  ): Promise<ISpotifyPaging<ISpotifyEpisode | null>>;
  getEpisode(episodeId: string): Promise<ISpotifyEpisode>;
}

export interface IFetchPodcastCandidatesOptions {
  mode: TPodcastRecommendationMode;
  topicQuery?: string;
  maxShowsToScan: number;
  episodesPerShow: number;
  maxVerifyCalls: number;
  maxHistoricalToVerify: number;
  /** Maximum in-flight Spotify API calls per wave (defaults to 4). */
  concurrency?: number;
}

export interface IFetchPodcastCandidatesResult {
  candidateMap: Map<string, IPodcastCandidate>;
  candidates: IPodcastCandidate[];
  warnings: string[];
  verifyResult: IVerifyPodcastResumeResult;
}

export function episodeToCandidate(
  episode: ISpotifyEpisode,
  fallbackShow: ISpotifyShow | undefined,
  opts: { isSavedShow?: boolean; isSavedEpisode?: boolean; source: string },
): IPodcastCandidate {
  const show = episode.show ?? fallbackShow;
  return {
    uri: episode.uri,
    title: episode.name,
    showName: show?.name ?? 'Unknown Show',
    showUri: show?.uri,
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
    isSavedShow: opts.isSavedShow,
    isSavedEpisode: opts.isSavedEpisode,
    source: opts.source,
  };
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type TWave2Task =
  | { kind: 'show_episodes'; show: ISpotifyShow }
  | { kind: 'search_verify'; episodeId: string; searchIndex: number };

type TWave2Value =
  | { kind: 'show_episodes'; page: ISpotifyPaging<ISpotifyEpisode | null> }
  | { kind: 'search_verify'; episode: ISpotifyEpisode };

/**
 * Fetches live Spotify podcast candidates in 3 bounded-parallel waves:
 * - Wave 1 (up to 3 concurrent calls): `getSavedEpisodes`, `getSavedShows`, and optional `searchEpisodes`.
 * - Wave 2 (bounded concurrency, default 4): per-show `getShowEpisodes` calls + up to 4 search `getEpisode` verifications.
 * - Wave 3 (bounded concurrency, default 4): `verifyPodcastResumeCandidates`.
 *
 * Candidate merging (`mergePodcastCandidate`) and warning collection always run in the
 * original deterministic order after each wave resolves.
 */
export async function fetchPodcastCandidates(
  profile: IEngineProfileV3,
  spotify: IPodcastCandidateFetcherClient,
  options: IFetchPodcastCandidatesOptions,
): Promise<IFetchPodcastCandidatesResult> {
  const concurrency = options.concurrency ?? DEFAULT_PODCAST_FETCH_CONCURRENCY;
  const warnings: string[] = [];
  const candidateMap = new Map<string, IPodcastCandidate>();

  const addEp = (ep: IPodcastCandidate): void => {
    if (!ep.uri) return;
    const prev = candidateMap.get(ep.uri);
    candidateMap.set(ep.uri, prev ? mergePodcastCandidate(prev, ep) : ep);
  };

  const searchQuery =
    options.topicQuery?.trim() ||
    (options.mode === 'discovery'
      ? Object.values(profile.podcast.topicVocabulary)
          .sort((a, b) => b.weight - a.weight)
          .slice(0, 3)
          .map((t) => t.term)
          .join(' ')
      : '');

  // ---- Wave 1: independent top-level reads in parallel --------------------
  const [savedEpsRes, savedShowsRes, searchedRes] = await Promise.allSettled([
    spotify.getSavedEpisodes({ limit: 30 }),
    spotify.getSavedShows({ limit: Math.min(50, options.maxShowsToScan * 2) }),
    searchQuery
      ? spotify.searchEpisodes(searchQuery, { limit: 10 })
      : Promise.resolve<ISpotifyPaging<ISpotifyEpisode | null> | null>(null),
  ]);

  // 1. Reduce saved episodes in deterministic order
  if (savedEpsRes.status === 'fulfilled') {
    for (const row of savedEpsRes.value.items ?? []) {
      if (row.episode && row.episode.uri) {
        addEp(
          episodeToCandidate(row.episode, undefined, {
            isSavedEpisode: true,
            source: 'saved_episodes',
          }),
        );
      }
    }
  } else {
    warnings.push(`Could not read saved episodes: ${formatErrorMessage(savedEpsRes.reason)}`);
  }

  // Prepare Wave 2 tasks from saved shows and search results
  const shows: ISpotifyShow[] =
    savedShowsRes.status === 'fulfilled'
      ? (savedShowsRes.value.items ?? [])
          .map((item) => item.show)
          .filter((s): s is ISpotifyShow => Boolean(s && s.id))
          .slice(0, options.maxShowsToScan)
      : [];

  const searchItems: Array<ISpotifyEpisode | null | undefined> =
    searchQuery && searchedRes.status === 'fulfilled' && searchedRes.value
      ? (searchedRes.value.items ?? [])
      : [];

  const wave2Tasks: TWave2Task[] = [];
  for (const show of shows) {
    wave2Tasks.push({ kind: 'show_episodes', show });
  }

  let verifiedSearchCount = 0;
  for (let i = 0; i < searchItems.length; i += 1) {
    const ep = searchItems[i];
    if (!ep || !ep.uri) continue;
    if (
      typeof ep.resume_point?.fully_played !== 'boolean' &&
      ep.id &&
      verifiedSearchCount < 4
    ) {
      verifiedSearchCount += 1;
      wave2Tasks.push({ kind: 'search_verify', episodeId: ep.id, searchIndex: i });
    }
  }

  // Once Spotify has exhausted its retry budget, do not start a later wave.
  const rateLimitFrom = (results: ReadonlyArray<{ status: string; reason?: unknown }>): unknown =>
    results.find((result) => result.status !== 'fulfilled' && isSpotifyRateLimitError(result.reason))?.reason;
  const firstRateLimit = rateLimitFrom([savedEpsRes, savedShowsRes, searchedRes]);

  // ---- Wave 2: per-show episodes + up to 4 search getEpisode calls --------
  const wave2Results: Array<TBoundedWaveTaskResult<TWave2Value>> = firstRateLimit
    ? wave2Tasks.map(() => ({ status: 'skipped', reason: firstRateLimit }))
    : await runBoundedWave<TWave2Task, TWave2Value>(
    wave2Tasks,
    async (task) => {
      if (task.kind === 'show_episodes') {
        const page = await spotify.getShowEpisodes(task.show.id, {
          limit: options.episodesPerShow,
          requirePlaybackPosition: false,
        });
        return { kind: 'show_episodes', page };
      }
      const episode = await spotify.getEpisode(task.episodeId);
      return { kind: 'search_verify', episode };
    },
    { concurrency, stopOnRateLimit: true },
  );

  // 2. Reduce saved shows & per-show episodes in original show order
  if (savedShowsRes.status === 'rejected') {
    warnings.push(`Could not read saved shows: ${formatErrorMessage(savedShowsRes.reason)}`);
  } else {
    for (let i = 0; i < shows.length; i += 1) {
      const show = shows[i]!;
      const taskRes = wave2Results[i]!;
      if (taskRes.status === 'fulfilled' && taskRes.value.kind === 'show_episodes') {
        for (const ep of taskRes.value.page.items ?? []) {
          if (ep && ep.uri) {
            addEp(
              episodeToCandidate(ep, show, {
                isSavedShow: true,
                source: 'saved_show',
              }),
            );
          }
        }
      } else if (taskRes.status !== 'fulfilled') {
        warnings.push(`Skipped show "${show.name}": ${formatErrorMessage(taskRes.reason)}`);
      }
    }
  }

  // 3. Reduce search results in original search order
  if (searchQuery) {
    if (searchedRes.status === 'rejected') {
      warnings.push(
        `Episode search failed for "${searchQuery}": ${formatErrorMessage(searchedRes.reason)}`,
      );
    } else {
      const verifiedBySearchIndex = new Map<number, ISpotifyEpisode>();
      for (let i = shows.length; i < wave2Tasks.length; i += 1) {
        const task = wave2Tasks[i]!;
        const taskRes = wave2Results[i]!;
        if (
          task.kind === 'search_verify' &&
          taskRes.status === 'fulfilled' &&
          taskRes.value.kind === 'search_verify'
        ) {
          verifiedBySearchIndex.set(task.searchIndex, taskRes.value.episode);
        }
      }

      for (let i = 0; i < searchItems.length; i += 1) {
        const ep = searchItems[i];
        if (!ep || !ep.uri) continue;
        const resolved = verifiedBySearchIndex.get(i) ?? ep;
        addEp(episodeToCandidate(resolved, undefined, { source: 'search' }));
      }
    }
  }

  // ---- Wave 3: live resume_point verification with bounded concurrency ----
  const priorRateLimit = firstRateLimit ?? rateLimitFrom(wave2Results);
  if (priorRateLimit) warnings.push('Spotify rate limit reached; deferred remaining playback verification.');
  const verifyResult = await verifyPodcastResumeCandidates(candidateMap, profile, spotify, {
    mode: options.mode,
    maxVerifyCalls: options.maxVerifyCalls,
    maxHistoricalToVerify: options.maxHistoricalToVerify,
    concurrency,
    skipVerification: Boolean(priorRateLimit),
  });
  warnings.push(...verifyResult.warnings);

  return {
    candidateMap,
    candidates: [...candidateMap.values()],
    warnings,
    verifyResult,
  };
}
