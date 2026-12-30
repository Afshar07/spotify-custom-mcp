// Private automatic profile pointer and projection contract shared with the publisher.
import type { IEngineProfileStats, IEngineProfileV3, IMusicInteraction, IPodcastInteraction } from './types.js';

export const PROFILE_MANIFEST_NAME = 'engine-profile-v3-current.json';
export const AUTO_PROFILE_PREFIX = 'engine-profile-v3-auto-';
export const PROFILE_MAX_BYTES = 2 * 1024 * 1024;
export const PROFILE_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const digestRE = /^[a-f0-9]{64}$/;

export interface RefreshSnapshot {
  archiveDigest: string;
  runId: string;
  /** Digest of versioned verified recording metadata; optional on old manifests. */
  identityDigest?: string;
  sources: number;
  archiveMusic: number;
  archivePodcasts: number;
  observerMusic: number;
  observerPodcasts: number;
}
export interface ProfileManifest {
  version: 1;
  digest: string;
  asOfMs: number;
  snapshot: RefreshSnapshot;
  stats: IEngineProfileStats;
  previousDigest?: string;
}
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const hex = (value: unknown): value is string => typeof value === 'string' && digestRE.test(value);
export function parseRefreshSnapshot(value: unknown): RefreshSnapshot {
  if (!value || typeof value !== 'object') throw Error('Invalid refresh snapshot');
  const v = value as RefreshSnapshot;
  if (!hex(v.archiveDigest) || !hex(v.runId) || (v.identityDigest !== undefined && !hex(v.identityDigest)) || !count(v.sources) || v.sources < 1 ||
      !count(v.archiveMusic) || !count(v.archivePodcasts) || !count(v.observerMusic) ||
      !count(v.observerPodcasts) || v.archiveMusic + v.archivePodcasts === 0) {
    throw Error('Invalid refresh snapshot');
  }
  return v;
}
export function snapshotKey(s: Pick<RefreshSnapshot, 'archiveDigest' | 'runId' | 'identityDigest'>): string {
  return `${s.archiveDigest}:${s.runId}${s.identityDigest ? `:${s.identityDigest}` : ''}`;
}
export function validateProfileCoverage(stats: IEngineProfileStats, s: RefreshSnapshot): void {
  if (!stats || stats.archiveMusicCount !== s.archiveMusic || stats.archivePodcastCount !== s.archivePodcasts ||
      !count(stats.observerMusicCount) || !count(stats.observerPodcastCount) ||
      stats.observerMusicCount > s.observerMusic || stats.observerPodcastCount > s.observerPodcasts ||
      stats.observerMusicCount < Math.max(0, s.observerMusic - Math.max(2, Math.floor(s.observerMusic * 0.02))) ||
      stats.observerPodcastCount < Math.max(0, s.observerPodcasts - Math.max(2, Math.floor(s.observerPodcasts * 0.02))) ||
      !count(stats.earliestEventMs) || !count(stats.latestEventMs) || stats.earliestEventMs > stats.latestEventMs) {
    throw Error('Profile source coverage regression');
  }
}
export function parseProfileManifest(value: unknown): ProfileManifest {
  if (!value || typeof value !== 'object') throw Error('Invalid profile manifest');
  const v = value as ProfileManifest;
  if (v.version !== 1 || !hex(v.digest) || !count(v.asOfMs) ||
      (v.previousDigest !== undefined && (!hex(v.previousDigest) || v.previousDigest === v.digest))) {
    throw Error('Invalid profile manifest');
  }
  const s = parseRefreshSnapshot(v.snapshot);
  validateProfileCoverage(v.stats, s);
  if (v.asOfMs !== v.stats.latestEventMs) throw Error('Profile manifest cutoff mismatch');
  return v;
}
export function matchesManifest(profile: IEngineProfileV3, manifest: ProfileManifest): boolean {
  const a = profile.stats, b = manifest.stats;
  return profile.asOfMs === manifest.asOfMs && profile.timeZone === 'Asia/Tehran' &&
    a.archiveMusicCount === b.archiveMusicCount && a.archivePodcastCount === b.archivePodcastCount &&
    a.observerMusicCount === b.observerMusicCount && a.observerPodcastCount === b.observerPodcastCount &&
    a.earliestEventMs === b.earliestEventMs && a.latestEventMs === b.latestEventMs;
}

// Minimal normalized database projection. No IP, device, platform, or raw capture fields.
export interface ProjectedPlay {
  id: string;
  timestamp_ms: string;
  listened_ms: string;
  content_type: 'music' | 'podcast';
  spotify_uri: string | null;
  item_name: string | null;
  creator_name: string | null;
  collection_name: string | null;
  reason_start: string | null;
  reason_end: string | null;
  shuffle: boolean | null;
  skipped: boolean | null;
  play_outcome?: string | null;
  item_duration_ms?: string | null;
  listening_session_id?: string | null;
}
export type ProjectedInteraction = IMusicInteraction | IPodcastInteraction;
export function projectInteraction(
  row: ProjectedPlay,
  source: 'archive' | 'observer',
  archiveByUri?: ReadonlyMap<string, ProjectedInteraction>,
): ProjectedInteraction | undefined {
  const timestampMs = Number(row.timestamp_ms), msPlayed = Number(row.listened_ms);
  // Do not turn missing timestamps or durations into zero.
  if (!row.timestamp_ms || !row.listened_ms || !count(timestampMs) || !Number.isFinite(msPlayed) || msPlayed < 0) return;
  const uri = row.spotify_uri?.trim();
  const prior = uri ? archiveByUri?.get(uri) : undefined;
  const priorMusic = prior && 'artist' in prior ? prior : undefined;
  const priorPodcast = prior && 'showName' in prior ? prior : undefined;
  const title = row.item_name?.trim();
  const artist = row.creator_name?.trim() || priorMusic?.artist;
  const collection = row.collection_name?.trim();
  const durationMs = Number(row.item_duration_ms);
  const outcome = row.play_outcome ?? '';
  const reasonEnd = source === 'observer' && ['completed', 'near_complete'].includes(outcome) ? 'trackdone'
    : source === 'observer' && ['skipped', 'quick_skip'].includes(outcome) ? 'fwdbtn' : row.reason_end;
  const common = {
    timestampMs, msPlayed, source, reasonStart: row.reason_start, reasonEnd,
    ...(source === 'observer' ? { confidence: 0.9, ...(row.listening_session_id ? { sessionId: row.listening_session_id } : {}) } : {}),
    ...(source === 'observer' && Number.isFinite(durationMs) && durationMs > 0 ? { durationMs } : {}),
  };
  if (row.content_type === 'music' && uri && (title || priorMusic?.title) && artist) {
    const album = collection || priorMusic?.album;
    return {
      ...common, uri, title: title || priorMusic!.title, artist, ...(album ? { album } : {}),
      shuffle: row.shuffle, skipped: source === 'observer' && outcome.includes('skip') ? true : row.skipped,
    };
  }
  if (row.content_type === 'podcast') {
    const showName = collection || (source === 'observer' ? row.creator_name?.trim() : undefined) || priorPodcast?.showName;
    if (!showName || (!uri && (source === 'observer' || !title))) return;
    return { ...common, uri: uri || `episode:${showName}:${title}`, episodeTitle: title || priorPodcast?.episodeTitle || 'Untitled Episode', showName };
  }
}
