// Portable V3 Engine Profile assembly, validation, serialization, and taste inspection.
// Zero Node-only dependencies so Cloudflare Workers can import directly.

import {
  isCompactEngineProfileV3,
  packEngineProfileV3,
  unpackEngineProfileV3,
} from './compact-codec.js';
import { buildMusicProfile, type IMusicProfileBuildOptions } from './music-builder.js';
import { computeMultiHorizonAffinity } from './music-ranker.js';
import { roundNum } from './normalize.js';
import { buildPodcastProfile, type IPodcastProfileBuildOptions } from './podcast-builder.js';
import {
  ENGINE_PROFILE_V3_ALGORITHM,
  ENGINE_PROFILE_V3_SCHEMA_VERSION,
  type IEngineProfileV3,
  type IMusicInteraction,
  type IPodcastInteraction,
} from './types.js';

export interface IEngineBuildOptions {
  asOfMs?: number;
  timeZone?: string;
  music?: IMusicProfileBuildOptions;
  podcast?: IPodcastProfileBuildOptions;
}

/**
 * Builds a complete unified V3 Music + Podcast Engine Profile from normalized interactions.
 */
export function buildEngineProfileV3(
  musicInteractions: IMusicInteraction[],
  podcastInteractions: IPodcastInteraction[],
  options: IEngineBuildOptions = {},
): IEngineProfileV3 {
  const timeZone = options.timeZone ?? 'UTC';
  let earliestEventMs: number | null = null;
  let latestEventMs: number | null = null;
  let archiveMusicCount = 0;
  let observerMusicCount = 0;
  let archivePodcastCount = 0;
  let observerPodcastCount = 0;

  for (const m of musicInteractions) {
    if (m.source === 'observer') observerMusicCount += 1;
    else archiveMusicCount += 1;
    if (earliestEventMs === null || m.timestampMs < earliestEventMs) earliestEventMs = m.timestampMs;
    if (latestEventMs === null || m.timestampMs > latestEventMs) latestEventMs = m.timestampMs;
  }
  for (const p of podcastInteractions) {
    if (p.source === 'observer') observerPodcastCount += 1;
    else archivePodcastCount += 1;
    if (earliestEventMs === null || p.timestampMs < earliestEventMs) earliestEventMs = p.timestampMs;
    if (latestEventMs === null || p.timestampMs > latestEventMs) latestEventMs = p.timestampMs;
  }

  const asOfMs = options.asOfMs ?? latestEventMs ?? Date.now();
  const music = buildMusicProfile(musicInteractions, {
    ...options.music,
    asOfMs,
    timeZone,
  });
  const podcast = buildPodcastProfile(podcastInteractions, {
    ...options.podcast,
    asOfMs,
    timeZone,
  });

  return {
    schemaVersion: ENGINE_PROFILE_V3_SCHEMA_VERSION,
    algorithm: ENGINE_PROFILE_V3_ALGORITHM,
    builtAtMs: Date.now(),
    asOfMs,
    timeZone,
    stats: {
      archiveMusicCount,
      observerMusicCount,
      archivePodcastCount,
      observerPodcastCount,
      earliestEventMs,
      latestEventMs,
    },
    music,
    podcast,
  };
}

/**
 * Validates and narrows an untrusted JSON value (either compact `encoding: 'compact-v3'`
 * or legacy verbose format) into an `IEngineProfileV3`.
 */
export function parseEngineProfileV3(value: unknown): IEngineProfileV3 {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid V3 engine profile: expected a JSON object.');
  }
  if (isCompactEngineProfileV3(value)) {
    return unpackEngineProfileV3(value);
  }
  const obj = value as Record<string, unknown>;
  if (
    obj.schemaVersion !== ENGINE_PROFILE_V3_SCHEMA_VERSION ||
    obj.algorithm !== ENGINE_PROFILE_V3_ALGORITHM
  ) {
    throw new Error(
      `Unsupported engine profile version/algorithm (expected v${ENGINE_PROFILE_V3_SCHEMA_VERSION} / ${ENGINE_PROFILE_V3_ALGORITHM}).`,
    );
  }
  if (typeof obj.asOfMs !== 'number' || !Number.isFinite(obj.asOfMs) || obj.asOfMs < 0) {
    throw new Error('Invalid V3 engine profile: missing valid asOfMs.');
  }
  if (typeof obj.timeZone !== 'string' || !obj.timeZone) {
    throw new Error('Invalid V3 engine profile: missing valid timeZone.');
  }
  if (!obj.music || typeof obj.music !== 'object') {
    throw new Error('Invalid V3 engine profile: missing music section.');
  }
  if (!obj.podcast || typeof obj.podcast !== 'object') {
    throw new Error('Invalid V3 engine profile: missing podcast section.');
  }

  const music = obj.music as Record<string, unknown>;
  const podcast = obj.podcast as Record<string, unknown>;
  if (
    !music.tracks || typeof music.tracks !== 'object' ||
    !music.artists || typeof music.artists !== 'object' ||
    !Array.isArray(music.clusters) ||
    !Array.isArray(music.globalHourlyProfile) || music.globalHourlyProfile.length !== 24
  ) {
    throw new Error('Invalid V3 engine profile: malformed music profile tables.');
  }
  if (
    !podcast.shows || typeof podcast.shows !== 'object' ||
    !podcast.episodes || typeof podcast.episodes !== 'object' ||
    !podcast.topicVocabulary || typeof podcast.topicVocabulary !== 'object' ||
    !Array.isArray(podcast.globalHourlyProfile) || podcast.globalHourlyProfile.length !== 24
  ) {
    throw new Error('Invalid V3 engine profile: malformed podcast profile tables.');
  }

  return obj as unknown as IEngineProfileV3;
}

export const WORKER_PROFILE_MAX_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes (matches Worker RecommendationStorage hard cap)
export const WORKER_PROFILE_WARN_HEADROOM_BYTES = 256 * 1024; // Warn when headroom drops below 256 KiB

export interface IProfileSizeReport {
  bytes: number;
  maxBytes: number;
  headroomBytes: number;
  headroomKiB: number;
  utilizationPct: number;
  withinWorkerLimit: boolean;
  lowHeadroomWarning: boolean;
  warningMessage: string | null;
}

export function serializeEngineProfileV3(
  profile: IEngineProfileV3,
  options: { compact?: boolean } = {},
): string {
  if (options.compact === false) {
    return JSON.stringify(profile);
  }
  return JSON.stringify(packEngineProfileV3(profile));
}

/**
 * Measures UTF-8 byte size and headroom against the 2 MiB Cloudflare Worker profile limit.
 * Never truncates or silently discards evidence.
 */
export function inspectEngineProfileSize(
  serializedOrProfile: string | IEngineProfileV3,
  maxBytes = WORKER_PROFILE_MAX_BYTES,
): IProfileSizeReport {
  const serialized =
    typeof serializedOrProfile === 'string'
      ? serializedOrProfile
      : serializeEngineProfileV3(serializedOrProfile, { compact: true });
  const bytes = new TextEncoder().encode(serialized).byteLength;
  const headroomBytes = maxBytes - bytes;
  const headroomKiB = roundNum(headroomBytes / 1024, 1);
  const utilizationPct = roundNum((bytes / maxBytes) * 100, 2);
  const withinWorkerLimit = bytes <= maxBytes;
  const lowHeadroomWarning = withinWorkerLimit && headroomBytes < WORKER_PROFILE_WARN_HEADROOM_BYTES;

  let warningMessage: string | null = null;
  if (!withinWorkerLimit) {
    warningMessage = `Compact profile (${bytes} bytes) exceeds the ${maxBytes}-byte (2 MiB) Worker limit by ${bytes - maxBytes} bytes. Do not enable this profile on the hosted Worker; no evidence was truncated.`;
  } else if (lowHeadroomWarning) {
    warningMessage = `Compact profile has only ${headroomKiB} KiB of headroom under the 2 MiB Worker limit (${utilizationPct}% used).`;
  }

  return {
    bytes,
    maxBytes,
    headroomBytes,
    headroomKiB,
    utilizationPct,
    withinWorkerLimit,
    lowHeadroomWarning,
    warningMessage,
  };
}

/**
 * Packs a profile to the exact production `compact-v3` wire representation and unpacks it
 * back through `parseEngineProfileV3`, along with its exact Worker size/headroom report.
 */
export function roundTripCompactProfileV3(profile: IEngineProfileV3): {
  profile: IEngineProfileV3;
  serialized: string;
  size: IProfileSizeReport;
} {
  const serialized = serializeEngineProfileV3(profile, { compact: true });
  const size = inspectEngineProfileSize(serialized);
  const unpacked = parseEngineProfileV3(JSON.parse(serialized) as unknown);
  return { profile: unpacked, serialized, size };
}

export interface ITasteProfileSummary {
  schemaVersion: number;
  algorithm: string;
  asOfIso: string;
  timeZone: string;
  coverage: {
    archiveMusicCount: number;
    observerMusicCount: number;
    archivePodcastCount: number;
    observerPodcastCount: number;
    earliestIso: string | null;
    latestIso: string | null;
  };
  music: {
    uniqueTracks: number;
    recordingIdentity?: { version: 1; aliases: number; verifiedIsrcs: number; ambiguousMetadataKeys: number };
    uniqueArtists: number;
    acceptedInteractions: number;
    peakHours: number[];
    topClusters: Array<{
      id: string;
      label: string;
      artistCount: number;
      momentumRatio: number;
      topArtists: string[];
    }>;
    topArtists: Array<{
      name: string;
      acceptedCount: number;
      affinity: number;
      momentumRatio: number;
      clusterId: string;
    }>;
    surgingArtists: Array<{
      name: string;
      momentumRatio: number;
      acceptedCount: number;
    }>;
    forgottenFavoritesSample: Array<{
      uri: string;
      title: string;
      artist: string;
      acceptedCount: number;
      dormancyScore: number;
    }>;
  };
  podcast: {
    uniqueShows: number;
    uniqueEpisodes: number;
    totalHours: number;
    typicalSessionMinutes: number;
    peakHours: number[];
    topShows: Array<{
      name: string;
      totalHours: number;
      episodeCount: number;
      momentumRatio: number;
      typicalDurationMinutes: number;
    }>;
    surgingShows: Array<{
      name: string;
      momentumRatio: number;
      shortHours: number;
      totalHours: number;
    }>;
    inProgressEpisodesSample: Array<{
      uri: string;
      title: string;
      showName: string;
      completionPercent: number;
    }>;
    topTopics: Array<{
      term: string;
      weight: number;
      showCount: number;
    }>;
  };
}

function findPeakHours(hourly: number[], topN = 4): number[] {
  return hourly
    .map((val, hour) => ({ hour, val }))
    .sort((a, b) => b.val - a.val)
    .slice(0, topN)
    .map((x) => x.hour);
}

/** Produces a concise, structured inspection summary of a V3 engine profile. */
export function summarizeTasteProfile(profile: IEngineProfileV3, topN = 8): ITasteProfileSummary {
  const { music, podcast } = profile;

  const artistsArr = Object.values(music.artists);
  const topArtists = [...artistsArr]
    .filter((a) => a.acceptedCount >= 3)
    .map((a) => ({
      name: a.name,
      acceptedCount: a.acceptedCount,
      affinity: roundNum(computeMultiHorizonAffinity(a.horizons, true), 3),
      momentumRatio: a.momentumRatio,
      clusterId: a.clusterId,
      rankScore: computeMultiHorizonAffinity(a.horizons, true) * Math.log1p(a.acceptedCount),
    }))
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, topN)
    .map(({ rankScore: _r, ...rest }) => rest);

  const surgingArtists = [...artistsArr]
    .filter((a) => a.horizons.shortWeight >= 1.5 && a.momentumRatio >= 1.35)
    .sort((a, b) => b.momentumRatio * Math.log1p(b.horizons.shortWeight) - a.momentumRatio * Math.log1p(a.horizons.shortWeight))
    .slice(0, topN)
    .map((a) => ({
      name: a.name,
      momentumRatio: a.momentumRatio,
      acceptedCount: a.acceptedCount,
    }));

  const forgottenFavoritesSample = music.forgottenFavoriteUris
    .slice(0, topN)
    .map((uri) => music.tracks[uri])
    .filter((t): t is NonNullable<typeof t> => Boolean(t))
    .map((t) => ({
      uri: t.uri,
      title: t.title,
      artist: t.artist,
      acceptedCount: t.acceptedCount,
      dormancyScore: t.dormancyScore,
    }));

  const showsArr = Object.values(podcast.shows);
  const topShows = [...showsArr]
    .sort((a, b) => b.totalHours - a.totalHours)
    .slice(0, topN)
    .map((s) => ({
      name: s.name,
      totalHours: s.totalHours,
      episodeCount: s.episodeCount,
      momentumRatio: s.momentumRatio,
      typicalDurationMinutes: s.typicalDurationMinutes,
    }));

  const surgingShows = [...showsArr]
    .filter((s) => s.shortHours >= 0.15 && s.momentumRatio >= 1.35)
    .sort((a, b) => b.momentumRatio * Math.log1p(b.shortHours * 4) - a.momentumRatio * Math.log1p(a.shortHours * 4))
    .slice(0, topN)
    .map((s) => ({
      name: s.name,
      momentumRatio: s.momentumRatio,
      shortHours: s.shortHours,
      totalHours: s.totalHours,
    }));

  const inProgressEpisodesSample = Object.values(podcast.episodes)
    .filter((e) => e.status === 'in_progress')
    .sort((a, b) => b.lastPlayedMs - a.lastPlayedMs)
    .slice(0, topN)
    .map((e) => ({
      uri: e.uri,
      title: e.title,
      showName: e.showName,
      completionPercent: roundNum(e.estimatedCompletion * 100, 1),
    }));

  const topTopics = Object.values(podcast.topicVocabulary)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 15)
    .map((t) => ({
      term: t.term,
      weight: t.weight,
      showCount: t.showCount,
    }));

  return {
    schemaVersion: profile.schemaVersion,
    algorithm: profile.algorithm,
    asOfIso: new Date(profile.asOfMs).toISOString(),
    timeZone: profile.timeZone,
    coverage: {
      archiveMusicCount: profile.stats.archiveMusicCount,
      observerMusicCount: profile.stats.observerMusicCount,
      archivePodcastCount: profile.stats.archivePodcastCount,
      observerPodcastCount: profile.stats.observerPodcastCount,
      earliestIso: profile.stats.earliestEventMs ? new Date(profile.stats.earliestEventMs).toISOString() : null,
      latestIso: profile.stats.latestEventMs ? new Date(profile.stats.latestEventMs).toISOString() : null,
    },
    music: {
      uniqueTracks: music.uniqueTracks,
      ...(music.recordingIdentity ? { recordingIdentity: { version: 1, aliases: Object.keys(music.recordingIdentity.aliasToUri).length, verifiedIsrcs: Object.keys(music.recordingIdentity.isrcToUri).length, ambiguousMetadataKeys: music.recordingIdentity.blocked.length } } : {}),
      uniqueArtists: music.uniqueArtists,
      acceptedInteractions: music.acceptedInteractions,
      peakHours: findPeakHours(music.globalHourlyProfile),
      topClusters: music.clusters.slice(0, topN).map((c) => ({
        id: c.id,
        label: c.label,
        artistCount: c.artistCount,
        momentumRatio: c.momentumRatio,
        topArtists: c.topArtists.slice(0, 4),
      })),
      topArtists,
      surgingArtists,
      forgottenFavoritesSample,
    },
    podcast: {
      uniqueShows: podcast.uniqueShows,
      uniqueEpisodes: podcast.uniqueEpisodes,
      totalHours: podcast.totalHours,
      typicalSessionMinutes: podcast.typicalSessionMinutes,
      peakHours: findPeakHours(podcast.globalHourlyProfile),
      topShows,
      surgingShows,
      inProgressEpisodesSample,
      topTopics,
    },
  };
}
