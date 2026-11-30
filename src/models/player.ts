import type { ISpotifyEpisode } from './podcast.js';
import type { ISpotifyTrack } from './spotify.js';

// ---- Spotify API shapes ----------------------------------------------------

export type TSpotifyPlaybackItem = ISpotifyTrack | ISpotifyEpisode;
export type TSpotifyRepeatState = 'off' | 'track' | 'context';

export interface ISpotifyDevice {
  id?: string | null;
  is_active?: boolean;
  is_private_session?: boolean;
  is_restricted?: boolean;
  name?: string;
  type?: string;
  volume_percent?: number | null;
  supports_volume?: boolean;
}

export interface ISpotifyPlaybackContext {
  type?: string;
  uri?: string | null;
  href?: string | null;
  external_urls?: Record<string, string>;
}

export interface ISpotifyPlaybackActions {
  interrupting_playback?: boolean;
  pausing?: boolean;
  resuming?: boolean;
  seeking?: boolean;
  skipping_next?: boolean;
  skipping_prev?: boolean;
  toggling_repeat_context?: boolean;
  toggling_shuffle?: boolean;
  toggling_repeat_track?: boolean;
  transferring_playback?: boolean;
}

/** Response of `GET /me/player` and `GET /me/player/currently-playing`. */
export interface ISpotifyPlaybackState {
  device?: ISpotifyDevice | null;
  repeat_state?: TSpotifyRepeatState;
  shuffle_state?: boolean;
  context?: ISpotifyPlaybackContext | null;
  /** Unix milliseconds when playback last changed. */
  timestamp?: number;
  /** Can be `null` when no item is progress-tracked (for example an ad). */
  progress_ms?: number | null;
  is_playing?: boolean;
  item?: TSpotifyPlaybackItem | null;
  currently_playing_type?: string;
  actions?: ISpotifyPlaybackActions;
}

export interface ISpotifyQueue {
  currently_playing?: TSpotifyPlaybackItem | null;
  queue?: TSpotifyPlaybackItem[];
}

export interface ISpotifyDevices {
  devices?: ISpotifyDevice[];
}

// ---- Tool-level results ----------------------------------------------------

export type TPlaybackMediaType = 'track' | 'episode';

export interface IPlaybackShowRef {
  id: string;
  name: string;
}

export interface IPlaybackTrackItem {
  mediaType: 'track';
  id: string;
  uri: string;
  name: string;
  artists: string[];
  album: string;
  durationMs: number;
  explicit: boolean;
  url?: string;
  isLocal?: boolean;
}

export interface IPlaybackEpisodeItem {
  mediaType: 'episode';
  id: string;
  uri: string;
  name: string;
  show?: IPlaybackShowRef;
  durationMs?: number;
  explicit?: boolean;
  url?: string;
}

export type TPlaybackItemSummary = IPlaybackTrackItem | IPlaybackEpisodeItem;

export interface IPlaybackDeviceSummary {
  id?: string;
  name: string;
  type: string;
  isActive: boolean;
  isPrivateSession: boolean;
  isRestricted: boolean;
  volumePercent?: number | null;
  supportsVolume?: boolean;
}

export interface IPlaybackContextSummary {
  type?: string;
  uri?: string;
  url?: string;
}

export interface IPlaybackProgress {
  progressMs: number;
  durationMs?: number;
  remainingMs?: number;
  /** One-decimal percentage of the item played; omitted when duration is unknown. */
  percent?: number;
}

export type TPlaybackUnavailableReason = 'no_active_playback' | 'no_active_device';

/** Shared by `get_playback_state` and `get_currently_playing`. */
export interface IPlaybackStateResult {
  available: boolean;
  reason?: TPlaybackUnavailableReason;
  detail?: string;
  isPlaying?: boolean;
  shuffle?: boolean;
  repeat?: TSpotifyRepeatState;
  progress?: IPlaybackProgress;
  device?: IPlaybackDeviceSummary;
  context?: IPlaybackContextSummary;
  item?: TPlaybackItemSummary;
  currentlyPlayingType?: string;
  /** ISO 8601 time when Spotify last changed playback state. */
  stateChangedAt?: string;
}

export interface IPlaybackQueueResult {
  available: boolean;
  reason?: TPlaybackUnavailableReason;
  detail?: string;
  currentlyPlaying?: TPlaybackItemSummary;
  queueCount: number;
  queue: TPlaybackItemSummary[];
}

export interface IDeviceListResult {
  activeDevice?: IPlaybackDeviceSummary;
  deviceCount: number;
  devices: IPlaybackDeviceSummary[];
  note?: string;
}

// ---- Playback control ------------------------------------------------------

export type TPlaybackControlAction =
  | 'play'
  | 'pause'
  | 'next'
  | 'previous'
  | 'seek'
  | 'set_volume'
  | 'set_repeat'
  | 'set_shuffle'
  | 'transfer'
  | 'queue_add';

/** Flat MCP input; `parsePlaybackCommand` narrows it per action. */
export interface IPlaybackControlInput {
  action: TPlaybackControlAction;
  deviceId?: string;
  contextUri?: string;
  uris?: string[];
  offsetPosition?: number;
  positionMs?: number;
  volumePercent?: number;
  repeatState?: TSpotifyRepeatState;
  shuffleState?: boolean;
  play?: boolean;
  queueUri?: string;
}

export type TPlaybackCommand =
  | { action: 'play'; deviceId?: string; contextUri?: string; uris?: string[]; offsetPosition?: number; positionMs?: number }
  | { action: 'pause'; deviceId?: string }
  | { action: 'next'; deviceId?: string }
  | { action: 'previous'; deviceId?: string }
  | { action: 'seek'; deviceId?: string; positionMs: number }
  | { action: 'set_volume'; deviceId?: string; volumePercent: number }
  | { action: 'set_repeat'; deviceId?: string; repeatState: TSpotifyRepeatState }
  | { action: 'set_shuffle'; deviceId?: string; shuffleState: boolean }
  | { action: 'transfer'; deviceId: string; play?: boolean }
  | { action: 'queue_add'; deviceId?: string; queueUri: string };

export interface IPlaybackControlResult {
  action: TPlaybackControlAction;
  status: 'ok';
  deviceId?: string;
  uri?: string;
}

export interface IPlayPlaybackOptions {
  deviceId?: string;
  contextUri?: string;
  uris?: string[];
  offsetPosition?: number;
  positionMs?: number;
}
