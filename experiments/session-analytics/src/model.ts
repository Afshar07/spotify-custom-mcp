/**
 * Subset of the observer's `spotify.playback-event` v1 contract that this
 * analyzer reads. The contract itself is documented in
 * `experiments/spotify-session-observer/README.md`; nothing here may invent
 * fields that the observer does not write.
 */

export interface RawTrack {
  uri?: string;
  name?: string;
  artist?: string;
  album?: string;
  duration_ms?: number;
}

export interface RawPlayback {
  is_playing?: boolean;
  position_ms?: number;
}

export interface RawEvent {
  kind: 'playback_event';
  session_id: string;
  seq: number;
  type: string;
  received_at_ms: number;
  posted_at_ms?: number;
  delivery_latency_ms?: number;
  track?: RawTrack;
  playback?: RawPlayback;
  raw?: Record<string, string>;
}

export interface RawHeader {
  kind: 'session_header';
  session_id: string;
  schema: string;
  schema_version: number;
  started_at_ms: number;
  zone_id?: string;
  app?: { version_name?: string; version_code?: number };
  device?: { manufacturer?: string; model?: string; android_release?: string; sdk_int?: number };
  assumptions?: { track_duration_unit?: string; playback_position_unit?: string };
}

export interface RawEnd {
  kind: 'session_end';
  session_id: string;
  ended_at_ms: number;
  event_count: number;
  reason: string;
}

export type RawRecord = RawHeader | RawEvent | RawEnd;

/** One capture file: header, events, and an optional end record. */
export interface Capture {
  file: string;
  header: RawHeader;
  events: RawEvent[];
  end?: RawEnd;
}

/**
 * An event placed on the listening clock.
 *
 * `atMs` is `posted_at_ms` — the time Spotify posted the broadcast — falling
 * back to `received_at_ms` only when the record has no posted time. Delivery is
 * not a timeline: a cached app defers every broadcast by about two minutes.
 */
export interface TimelineEvent {
  file: string;
  sessionId: string;
  seq: number;
  type: string;
  atMs: number;
  usedReceivedAt: boolean;
  track?: RawTrack;
  playback?: RawPlayback;
  raw: Record<string, string>;
}

export interface LoadResult {
  captures: Capture[];
  /** Files that could not be read as captures, with the reason. */
  problems: string[];
}
