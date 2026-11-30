import {
  EListeningStatus,
  type IEpisodeShowRef,
  type IListenedEpisode,
  type IListenedEpisodeFailure,
  type IListenedEpisodeOptions,
  type IListenedEpisodeResult,
  type ISpotifyEpisode,
} from '../models/podcast.js';
import { SpotifyApiError, SpotifyScopeError, type SpotifyClient } from '../spotify.js';

export const LISTENING_MAX_SHOWS = 20;
export const LISTENING_MAX_EPISODES_PER_SHOW = 100;
export const LISTENING_MAX_RESULTS = 50;
const MAX_SCAN_EPISODES = 500;
const MAX_SCAN_REQUESTS = 22;
const PAGE_SIZE = 50;
const LISTENING_NOTE =
  'Spotify resume points show playback progress without listening dates. Release dates describe publication. The scan covers saved/followed shows or the specified show, so episodes outside that scope may be missed.';

function milliseconds(value: number | undefined): number | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function summarizeProgress(
  episode: ISpotifyEpisode,
  show: IEpisodeShowRef,
  fullyPlayed: boolean | null,
  resumePositionMs: number | null,
): IListenedEpisode {
  const durationMs = milliseconds(episode.duration_ms);
  let completionPercent: number | null = null;
  if (fullyPlayed) {
    completionPercent = 100;
  } else if (durationMs && resumePositionMs !== null) {
    completionPercent = Math.round(Math.min(resumePositionMs / durationMs, 1) * 10_000) / 100;
  }
  return {
    id: episode.id,
    uri: episode.uri,
    name: episode.name,
    show,
    durationMs,
    resumePositionMs,
    completionPercent,
    fullyPlayed,
    releaseDate: episode.release_date ?? null,
    url: episode.external_urls?.spotify ?? `https://open.spotify.com/episode/${episode.id}`,
  };
}

export async function getListenedEpisodes(
  spotify: Pick<SpotifyClient, 'checkPodcastListeningScopes' | 'getSavedShows' | 'getShow' | 'getShowEpisodes'>,
  { maxShows, maxEpisodesPerShow, maxResults, status, showId }: IListenedEpisodeOptions,
): Promise<IListenedEpisodeResult> {
  await spotify.checkPodcastListeningScopes(!showId);

  const result: IListenedEpisodeResult = {
    scope: showId ? 'show' : 'saved_shows',
    note: LISTENING_NOTE,
    episodes: [],
    scan: {
      showsScanned: 0,
      episodesInspected: 0,
      matchingEpisodesDiscovered: 0,
      unavailableResumePoints: 0,
      scanTruncated: false,
      resultsTruncated: false,
      partialFailures: [],
    },
  };
  const { scan, episodes } = result;
  const shows = new Map<string, IEpisodeShowRef>();
  const matchedIds = new Set<string>();
  let requests = 0;
  let stopped = false;

  function recordFailure(error: unknown, location: Omit<IListenedEpisodeFailure, 'reason'>): void {
    const scopeError = error instanceof SpotifyScopeError ? error : undefined;
    const apiError = error instanceof SpotifyApiError ? error : undefined;
    const retryAfterSeconds = apiError?.retryAfterSeconds;
    let reason = scopeError?.message ?? 'Spotify data could not be retrieved.';
    if (retryAfterSeconds !== undefined) {
      reason = `Spotify rate limited the scan. Retry after ${retryAfterSeconds} seconds.`;
    } else if (apiError?.status === 403) {
      reason = 'Spotify denied this request. Check the app’s access and reconnect Spotify if the grant is missing a required scope.';
    }
    scan.partialFailures.push({
      ...location,
      status: apiError?.status,
      retryAfterSeconds,
      reason,
    });
    scan.scanTruncated = true;
    stopped = Boolean(scopeError) || apiError?.status === 429 || apiError?.status === 401;
  }

  if (showId) {
    try {
      requests++;
      const show = await spotify.getShow(showId);
      shows.set(showId, { id: showId, name: show.name });
    } catch (error) {
      recordFailure(error, { stage: 'show_details', showId });
    }
  } else {
    let offset = 0;
    // A normal saved-shows response fits on one page. Bound short pages as well.
    while (requests < 2 && offset < maxShows) {
      try {
        const limit = maxShows - offset;
        requests++;
        const page = await spotify.getSavedShows({ offset, limit });
        const items = page.items.slice(0, limit);
        for (const item of items) {
          const show = item?.show;
          if (show?.id) shows.set(show.id, { id: show.id, name: show.name });
        }
        offset += items.length;
        scan.scanTruncated = Boolean(page.next) || page.items.length > limit;
        if (!page.next || items.length === 0) break;
      } catch (error) {
        recordFailure(error, { stage: 'saved_shows', offset });
        break;
      }
    }
  }

  for (const show of shows.values()) {
    if (stopped || requests >= MAX_SCAN_REQUESTS || scan.episodesInspected >= MAX_SCAN_EPISODES) {
      scan.scanTruncated = true;
      break;
    }
    let offset = 0;
    let more = true;
    scan.showsScanned++;
    while (more && offset < maxEpisodesPerShow && requests < MAX_SCAN_REQUESTS && scan.episodesInspected < MAX_SCAN_EPISODES) {
      const limit = Math.min(PAGE_SIZE, maxEpisodesPerShow - offset, MAX_SCAN_EPISODES - scan.episodesInspected);
      try {
        requests++;
        const page = await spotify.getShowEpisodes(show.id, { offset, limit, requirePlaybackPosition: true });
        const items = page.items.slice(0, limit);
        for (const episode of items) {
          const point = episode?.resume_point;
          const fullyPlayed = typeof point?.fully_played === 'boolean' ? point.fully_played : null;
          const resumePositionMs = milliseconds(point?.resume_position_ms);
          const hasProgress = resumePositionMs !== null && resumePositionMs > 0;
          const isMatch = fullyPlayed === true || hasProgress;
          if (!isMatch && (fullyPlayed === null || resumePositionMs === null)) {
            scan.unavailableResumePoints++;
          }
          if (!episode?.id || !isMatch || matchedIds.has(episode.id)) continue;
          if (status === EListeningStatus.Completed && fullyPlayed !== true) continue;
          if (status === EListeningStatus.InProgress && fullyPlayed !== false) continue;
          matchedIds.add(episode.id);
          if (episodes.length < maxResults) {
            episodes.push(summarizeProgress(episode, show, fullyPlayed, resumePositionMs));
          }
        }
        scan.episodesInspected += items.length;
        offset += items.length;
        more = Boolean(page.next) || page.items.length > limit;
        if (!items.length) break;
      } catch (error) {
        recordFailure(error, { stage: 'show_episodes', showId: show.id, offset });
        break;
      }
    }
    if (more) scan.scanTruncated = true;
  }

  scan.matchingEpisodesDiscovered = matchedIds.size;
  scan.resultsTruncated = matchedIds.size > episodes.length;
  return result;
}
