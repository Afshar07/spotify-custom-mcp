import type {
  IDeviceListResult,
  IPlaybackContextSummary,
  IPlaybackDeviceSummary,
  IPlaybackEpisodeItem,
  IPlaybackProgress,
  IPlaybackQueueResult,
  IPlaybackStateResult,
  IPlaybackTrackItem,
  ISpotifyDevice,
  ISpotifyDevices,
  ISpotifyPlaybackContext,
  ISpotifyPlaybackState,
  ISpotifyQueue,
  TPlaybackItemSummary,
  TSpotifyPlaybackItem,
} from '../models/player.js';
import type { ISpotifyEpisode } from '../models/podcast.js';
import type { ISpotifyTrack } from '../models/spotify.js';
import { SpotifyApiError } from '../spotify.js';

export const NO_ACTIVE_PLAYBACK_NOTE =
  'Spotify reported no active playback. Open Spotify on a device and start playing, then retry.';
export const NO_ACTIVE_DEVICE_NOTE =
  'Spotify reported no active device. Open Spotify on a device and start playback, then retry.';
export const DEVICES_NOT_LISTED_NOTE =
  'No Spotify Connect devices were reported. Some device models are not supported by Spotify and are not listed.';

export function isEpisodeItem(item: TSpotifyPlaybackItem): item is ISpotifyEpisode {
  return item.type === 'episode' || item.uri.startsWith('spotify:episode:');
}

/** Spotify returns 404 on queue reads when no device is active. */
export function isNoActiveDeviceError(error: unknown): error is SpotifyApiError {
  return error instanceof SpotifyApiError && error.status === 404;
}

function toTrackItem(track: ISpotifyTrack): IPlaybackTrackItem {
  return {
    mediaType: 'track',
    id: track.id,
    uri: track.uri,
    name: track.name,
    artists: (track.artists ?? []).map((artist) => artist.name),
    album: track.album?.name ?? '',
    durationMs: track.duration_ms,
    explicit: track.explicit,
    ...(track.external_urls?.spotify ? { url: track.external_urls.spotify } : {}),
    ...(track.is_local ? { isLocal: true } : {}),
  };
}

function toEpisodeItem(episode: ISpotifyEpisode): IPlaybackEpisodeItem {
  return {
    mediaType: 'episode',
    id: episode.id,
    uri: episode.uri,
    name: episode.name,
    ...(episode.show?.id ? { show: { id: episode.show.id, name: episode.show.name } } : {}),
    ...(typeof episode.duration_ms === 'number' ? { durationMs: episode.duration_ms } : {}),
    ...(typeof episode.explicit === 'boolean' ? { explicit: episode.explicit } : {}),
    ...(episode.external_urls?.spotify ? { url: episode.external_urls.spotify } : {}),
  };
}

export function summarizePlaybackItem(
  item: TSpotifyPlaybackItem | null | undefined,
): TPlaybackItemSummary | undefined {
  if (!item) {
    return undefined;
  }
  return isEpisodeItem(item) ? toEpisodeItem(item) : toTrackItem(item);
}

function toDevice(device: ISpotifyDevice): IPlaybackDeviceSummary {
  return {
    ...(device.id ? { id: device.id } : {}),
    name: device.name ?? 'Unknown device',
    type: device.type ?? 'unknown',
    isActive: device.is_active === true,
    isPrivateSession: device.is_private_session === true,
    isRestricted: device.is_restricted === true,
    ...(device.volume_percent !== undefined ? { volumePercent: device.volume_percent } : {}),
    ...(typeof device.supports_volume === 'boolean' ? { supportsVolume: device.supports_volume } : {}),
  };
}

function toContext(context: ISpotifyPlaybackContext | null | undefined): IPlaybackContextSummary | undefined {
  if (!context || (!context.type && !context.uri)) {
    return undefined;
  }
  return {
    ...(context.type ? { type: context.type } : {}),
    ...(context.uri ? { uri: context.uri } : {}),
    ...(context.external_urls?.spotify ? { url: context.external_urls.spotify } : {}),
  };
}

function toProgress(progressMs: number, durationMs?: number): IPlaybackProgress {
  const progress = Math.max(progressMs, 0);
  if (typeof durationMs !== 'number' || durationMs <= 0) {
    return { progressMs: progress };
  }
  return {
    progressMs: progress,
    durationMs,
    remainingMs: Math.max(durationMs - progress, 0),
    percent: Math.round(Math.min(progress / durationMs, 1) * 1000) / 10,
  };
}

/** Normalizes a 200 playback response; `undefined` is Spotify's 204 (nothing active). */
export function normalizePlayback(
  state: ISpotifyPlaybackState | undefined,
): IPlaybackStateResult {
  if (!state) {
    return { available: false, reason: 'no_active_playback', detail: NO_ACTIVE_PLAYBACK_NOTE };
  }

  const item = summarizePlaybackItem(state.item);
  const result: IPlaybackStateResult = { available: true };

  if (typeof state.is_playing === 'boolean') {
    result.isPlaying = state.is_playing;
  }
  if (typeof state.shuffle_state === 'boolean') {
    result.shuffle = state.shuffle_state;
  }
  if (state.repeat_state) {
    result.repeat = state.repeat_state;
  }
  if (typeof state.progress_ms === 'number') {
    const durationMs = item?.mediaType === 'track' ? item.durationMs : item?.durationMs;
    result.progress = toProgress(state.progress_ms, durationMs);
  }
  const device = state.device ? toDevice(state.device) : undefined;
  if (device) {
    result.device = device;
  }
  const context = toContext(state.context);
  if (context) {
    result.context = context;
  }
  if (item) {
    result.item = item;
  }
  if (state.currently_playing_type) {
    result.currentlyPlayingType = state.currently_playing_type;
  }
  if (typeof state.timestamp === 'number' && Number.isFinite(state.timestamp)) {
    result.stateChangedAt = new Date(state.timestamp).toISOString();
  }

  return result;
}

/** Normalizes a queue response. 404 without an active device is handled by the caller. */
export function normalizeQueue(queue: ISpotifyQueue | undefined): IPlaybackQueueResult {
  if (!queue) {
    return {
      available: false,
      reason: 'no_active_playback',
      detail: NO_ACTIVE_PLAYBACK_NOTE,
      queueCount: 0,
      queue: [],
    };
  }
  const items = (queue.queue ?? [])
    .map((item) => summarizePlaybackItem(item))
    .filter((item): item is TPlaybackItemSummary => item !== undefined);
  const currentlyPlaying = summarizePlaybackItem(queue.currently_playing);

  return {
    available: true,
    ...(currentlyPlaying ? { currentlyPlaying } : {}),
    queueCount: items.length,
    queue: items,
  };
}

export function normalizeDevices(response: ISpotifyDevices | undefined): IDeviceListResult {
  const devices = (response?.devices ?? []).map(toDevice);
  const activeDevice = devices.find((device) => device.isActive);
  return {
    ...(activeDevice ? { activeDevice } : {}),
    deviceCount: devices.length,
    devices,
    ...(devices.length === 0 ? { note: DEVICES_NOT_LISTED_NOTE } : {}),
  };
}
