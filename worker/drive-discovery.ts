import { z } from 'zod';
import { SpotifyApiError, type SpotifyClient } from '../src/spotify.js';
import type { ISpotifyEpisode } from '../src/models/podcast.js';
import { publisherContext, type DriveCatalog, type DriveEpisode, type DriveProgress } from '../src/picker/drive.js';

export const driveProfile = z.object({
  asOf: z.string().datetime(),
  shows: z.array(z.string().trim().min(1).max(120)).max(8),
}).strict();
export type DriveProfile = z.infer<typeof driveProfile>;
export const DRIVE_DAY = 24 * 60 * 60 * 1000;

type ReadSpotify = Pick<SpotifyClient, 'getSavedShows' | 'getSavedEpisodes' | 'searchShows' | 'getShowEpisodes' | 'searchEpisodes' | 'getEpisode'>;
const spotifyId = /^[a-zA-Z0-9]{22}$/;
const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase();

const spotifyArtwork = /^https:\/\/(?:i\.scdn\.co|image-cdn-(?:ak|fa)\.spotifycdn\.com)\/image\/[A-Za-z0-9]{1,160}$/;
export function driveArtwork(images?: Array<{ url: string; width: number | null }>): string | undefined {
  return images?.filter(image => typeof image?.url === 'string' && spotifyArtwork.test(image.url))
    .sort((a, b) => Math.abs((a.width ?? 256) - 256) - Math.abs((b.width ?? 256) - 256))[0]?.url;
}

export function spotifyReleaseDate(ep: ISpotifyEpisode): string | undefined {
  const value = ep.release_date;
  if (typeof value !== 'string' || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value)) return;
  if (ep.release_date_precision === 'year') return value.slice(0, 4);
  if (ep.release_date_precision === 'month') return value.length >= 7 ? value.slice(0, 7) : undefined;
  return value;
}

export function driveShowId(value?: string): string | undefined {
  return value && spotifyId.test(value) ? value : undefined;
}

export function spotifyEpisodeProgress(ep: ISpotifyEpisode, checkedAt = Date.now()): DriveProgress | undefined {
  const ms = ep.resume_point?.resume_position_ms;
  const duration = ep.duration_ms;
  if (ep.resume_point?.fully_played !== false || ms == null || duration == null
      || !Number.isFinite(ms) || !Number.isFinite(duration) || ms < 0 || duration <= 0 || duration > 86400000) return;
  const totalSeconds = Math.ceil(duration / 1000);
  return { positionSeconds: Math.min(totalSeconds, Math.floor(ms / 1000)), totalSeconds, checkedAt };
}

export function driveTopic(value?: string) {
  return normalize(value ?? '').replace(/\s+/g, ' ');
}

/** The account's explicit Spotify resume point gates eligibility. Missing is unknown. */
export async function discoverDrive(spotify: ReadSpotify, profile: DriveProfile | undefined,
  topic: string, verify: string[], revision: string, includeSavedEpisodes = false): Promise<DriveCatalog> {
  const found = new Map<string, DriveEpisode>();
  const finished = new Set<string>();
  const affinity = new Map((profile?.shows ?? []).map((name, i) => [normalize(name), 8 - i]));
  const add = (ep: ISpotifyEpisode | null | undefined, show?: string, fallbackArt?: string, showId?: string) => {
    if (!ep || !spotifyId.test(ep.id)) return;
    if (ep.resume_point?.fully_played === true) {
      finished.add(ep.id);
      found.delete(ep.id);
      return;
    }
    const showName = (ep.show?.name ?? show)?.trim().slice(0, 120);
    const title = ep.name?.trim().slice(0, 240);
    const minutes = Math.round((ep.duration_ms ?? 0) / 60_000);
    if (ep.resume_point?.fully_played !== false || finished.has(ep.id) || !showName || !title
        || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440
        || ep.is_playable === false || ep.restrictions?.reason) return;
    found.set(ep.id, {
      id: ep.id, spotifyEpisodeId: ep.id, show: showName, title, minutes,
      description: publisherContext(ep.description ?? undefined),
      url: 'https://open.spotify.com/episode/' + ep.id, topics: [...(ep.languages ?? [])],
      affinity: affinity.get(normalize(showName)) ?? 0,
      spotifyProgress: spotifyEpisodeProgress(ep),
      artworkUrl: driveArtwork(ep.images),
      showArtworkUrl: driveArtwork(ep.show?.images) ?? fallbackArt,
      spotifyShowId: driveShowId(ep.show?.id) ?? showId,
      releaseDate: spotifyReleaseDate(ep),
    });
  };

  const available = async <T>(load: () => Promise<T>): Promise<T | undefined> => {
    try { return await load(); }
    catch (error) {
      // Removed or unavailable content should not break the rest of the catalog.
      if (error instanceof SpotifyApiError && (error.status === 404 || error.status === 410)) return;
      throw error;
    }
  };

  if (!topic) {
    // A bounded daily read adds bookmarked episodes to the V3 candidate pool;
    // missing or finished Spotify resume points are still excluded by add().
    if (includeSavedEpisodes) {
      try {
        const saved = await spotify.getSavedEpisodes({ limit: 20 });
        for (const row of saved.items ?? []) add(row.episode);
      } catch {
        // A missing library permission must not break followed-show discovery.
      }
    }
    const shows = new Map<string, { name: string; artwork?: string }>();
    for (const name of profile?.shows.slice(0, 4) ?? []) {
      const page = await spotify.searchShows(name, { limit: 5 });
      const exact = page.items.find(s => s?.name && normalize(s.name) === normalize(name));
      if (exact && spotifyId.test(exact.id)) shows.set(exact.id, { name: exact.name, artwork: driveArtwork(exact.images) });
    }
    const followed = await spotify.getSavedShows({ limit: 10 });
    for (const { show } of followed.items) {
      if (shows.size >= 7) break;
      if (show?.name && spotifyId.test(show.id)) shows.set(show.id, { name: show.name, artwork: driveArtwork(show.images) });
    }
    const day = Math.floor(Number(revision) / DRIVE_DAY);
    for (const [index, [id, { name, artwork }]] of [...shows.entries()].entries()) {
      // Keep new releases in the pool and rotate in older episodes each day.
      const offset = index < 2 || !Number.isFinite(day) ? 0 : (day % 3) * 10;
      let page = await available(() => spotify.getShowEpisodes(id, { limit: 10, offset, requirePlaybackPosition: true }));
      if (offset > 0 && page && !page.items.length) page = await available(() => spotify.getShowEpisodes(id, { limit: 10, requirePlaybackPosition: true }));
      for (const ep of page?.items ?? []) add(ep, name, artwork, id);
    }
  }
  if (topic) {
    const page = await spotify.searchEpisodes(topic, { limit: 10 });
    let unknown = 0;
    for (const ep of page.items) {
      if (!ep || !spotifyId.test(ep.id)) continue;
      if (typeof ep.resume_point?.fully_played === 'boolean' && ep.show?.name) add(ep);
      else if (!found.has(ep.id) && unknown++ < 4) add(await available(() => spotify.getEpisode(ep.id)));
    }
  }
  for (const id of verify.filter(id => spotifyId.test(id)).slice(0, 2)) {
    if (!found.has(id) && !finished.has(id)) add(await available(() => spotify.getEpisode(id)));
  }
  return { revision, episodes: [...found.values()], finished: [...finished] };
}
