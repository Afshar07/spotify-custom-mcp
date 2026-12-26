import { rankPodcastCandidates, type IEngineProfileV3 } from '../src/recommendation/v3/index.js';
import type { DriveRanker } from '../src/picker/drive.js';
import type { DriveProfile } from './drive-discovery.js';

function recentHours(show: IEngineProfileV3['podcast']['shows'][string]): number {
  return show.decayedHours90d ?? Math.sqrt(Math.max(0, show.shortHours * show.mediumHours));
}

/** Combine the existing daily Observer signal with V3's longer-horizon favorites. */
export function v3DriveDiscovery(profile: IEngineProfileV3, recent?: DriveProfile): DriveProfile {
  const ranked = Object.values(profile.podcast.shows)
    .sort((a, b) => recentHours(b) - recentHours(a) || a.name.localeCompare(b.name))
    .map(show => show.name.trim().slice(0, 120)).filter(Boolean);
  const shows = new Map<string, string>();
  for (const name of [...ranked.slice(0, 2), ...(recent?.shows.slice(0, 2) ?? []), ...ranked, ...(recent?.shows ?? [])]) {
    const key = name.normalize('NFKC').toLowerCase();
    if (!shows.has(key)) shows.set(key, name);
    if (shows.size >= 8) break;
  }
  return { asOf: new Date(profile.asOfMs).toISOString(), shows: [...shows.values()] };
}

/** Reuse the verified production podcast ranker, not a second Android algorithm. */
export function v3DriveRanker(profile: IEngineProfileV3): DriveRanker {
  return (episodes, { topic, budgetMinutes, now, resume }) => {
    const result = rankPodcastCandidates(profile, {
      candidates: episodes.map(episode => ({
        uri: 'spotify:episode:' + episode.spotifyEpisodeId,
        title: episode.title,
        showName: episode.show,
        showUri: episode.spotifyShowId ? 'spotify:show:' + episode.spotifyShowId : undefined,
        description: episode.description,
        durationMs: (episode.spotifyProgress?.totalSeconds ?? episode.minutes * 60) * 1000,
        releaseDate: episode.releaseDate,
        // Catalog admission requires an explicit live Spotify fully_played=false.
        // Keep missing timeline details unknown; no historical completion override.
        fullyPlayed: false,
        resumePositionMs: episode.spotifyProgress ? episode.spotifyProgress.positionSeconds * 1000 : null,
        source: 'observer_drive_catalog',
      })),
      rankingStrategy: 'decayed_show_hours_90d',
      mode: resume ? 'resume' : 'auto',
      topicQuery: topic,
      budgetMinutes,
      nowMs: now,
      timeZone: profile.timeZone,
      // The picker already applies the exact calendar-month filter.
      releaseRange: 'any',
      excludeCompleted: true,
      // One pick per request; filtering for unseen/different-show happens first.
      limit: 1,
    });
    return result.recommendations.map(item => ({
      id: item.candidate.uri.slice('spotify:episode:'.length),
      reason: item.primaryReason,
    }));
  };
}
