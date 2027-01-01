import { z } from 'zod';
import { sessionize } from '../experiments/session-analytics/src/sessionize.js';
import type { TimelineEvent } from '../experiments/session-analytics/src/model.js';
import type { IMusicSessionEvent } from '../src/recommendation/v3/types.js';

const MAX_EVENTS = 64;
const MAX_AGE_MS = 90 * 60_000;
const STALE_AFTER_MS = 15 * 60_000;
const instant = z.number().int().positive().safe();
const position = z.number().int().nonnegative().max(24 * 60 * 60_000);
const text = z.string().trim().min(1).max(200);
const trackUri = /^spotify:(?:track|episode|chapter):[A-Za-z0-9]{22}$/;
const track = z.object({
  uri: z.string().regex(trackUri).optional(), name: text.optional(), artist: text.optional(),
  album: text.optional(), duration_ms: position.optional(),
}).strict();
const playback = z.object({ is_playing: z.boolean().optional(), position_ms: position.optional() }).strict();
const event = z.object({
  seq: z.number().int().positive().safe(),
  type: z.enum(['metadata_changed', 'playback_state_changed', 'queue_changed', 'unknown_broadcast']),
  received_at_ms: instant, posted_at_ms: instant.optional(),
  source: z.literal("media_session").optional(), position_observed_at_ms: instant.optional(),
  track: track.optional(), playback: playback.optional(),
}).strict();
export const observerLiveSessionSchema = z.object({
  version: z.literal(1),
  capturedAtMs: instant,
  events: z.array(event).min(1).max(MAX_EVENTS),
}).strict().superRefine((snapshot, ctx) => {
  for (let i = 1; i < snapshot.events.length; i++) {
    if (snapshot.events[i]!.seq <= snapshot.events[i - 1]!.seq) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Observer sequence must increase', path: ['events', i, 'seq'] });
    }
  }
});
export type ObserverLiveSession = z.infer<typeof observerLiveSessionSchema>;

/**
 * The authenticated picker supplies only normalized fields from its own active
 * capture. Reuse the conservative same-file reconstruction; never credit a
 * seek, receipt-clock gap, or a zero-evidence skip. No upload or persistence.
 */
export function observerSessionContext(snapshot: ObserverLiveSession | undefined, nowMs: number) {
  if (!snapshot || Math.abs(snapshot.capturedAtMs - nowMs) > 2 * 60_000) return undefined;
  const events: TimelineEvent[] = snapshot.events.flatMap(e => {
    const mediaClock = e.source === 'media_session' && e.type === 'playback_state_changed' &&
      e.playback?.position_ms !== undefined && e.position_observed_at_ms !== undefined &&
      e.position_observed_at_ms <= e.received_at_ms ? e.position_observed_at_ms : undefined;
    const observed = e.posted_at_ms ?? mediaClock;
    const atMs = observed ?? e.received_at_ms;
    if (atMs < nowMs - MAX_AGE_MS || atMs > nowMs + 30_000 ||
        e.received_at_ms > snapshot.capturedAtMs + 30_000 || atMs > e.received_at_ms + 30_000) return [];
    return [{ file: 'observer-active', sessionId: 'observer-active', seq: e.seq,
      type: e.type, atMs, usedReceivedAt: observed === undefined,
      track: e.track, playback: e.playback, raw: {} }];
  }).sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
  const latest = sessionize(events).at(-1);
  if (!latest || nowMs - latest.endMs > STALE_AFTER_MS) return undefined;
  const recentPlays: IMusicSessionEvent[] = latest.segments.flatMap((p, index) => {
    if (!p.uri?.startsWith('spotify:track:') || !p.name || !p.artist) return [];
    // A completed listen is positive; only explicitly classified early
    // move-ons are negative. A supported partial >=30s is weaker positive
    // context, never a synthetic completion.
    let signal = p.outcome === 'completed' ? 1 : p.outcome === 'skipped' ? -0.5 :
      p.listenedMs >= 30_000 ? Math.min(0.8, 0.35 + 0.5 * p.listenedMs / Math.max(30_000, p.durationMs ?? 180_000)) : 0;
    // When only a start and the next track are observable, a playing state
    // supplies a bounded *provisional* interval, not a completed play. Only
    // trust a clock-backed last playback state of this exact identity; never
    // infer on a receipt-clock or a long/ambiguous gap. This is deliberately
    // weaker than confirmed reconstruction and never persisted to history.
    const next = latest.segments[index + 1];
    if (signal === 0 && p.endedBy === 'next_track' && next && p.durationMs && p.durationMs >= 30_000) {
      const last = events.filter(e => e.atMs >= p.startMs && e.atMs <= p.endMs &&
        e.type === 'playback_state_changed' && e.track?.uri === p.uri &&
        e.track?.name === p.name && e.track?.artist === p.artist).at(-1);
      const transition = events.find(e => e.atMs === next.startMs && e.track?.uri === next.uri && !e.usedReceivedAt);
      if (last && transition && !last.usedReceivedAt && last.playback?.is_playing === true &&
          last.playback.position_ms !== undefined && last.playback.position_ms <= p.durationMs) {
        const elapsed = next.startMs - last.atMs, remaining = p.durationMs - last.playback.position_ms;
        if (elapsed > 0 && elapsed <= remaining + 2_000 && elapsed <= 15 * 60_000) {
          const estimated = p.listenedMs + Math.min(remaining, elapsed);
          if (estimated >= 30_000) signal = Math.min(0.65, 0.3 + 0.4 * estimated / p.durationMs);
          else if (estimated > 0 && estimated < 30_000 && (p.startPositionMs ?? 30_000) < 5_000 &&
                   estimated < p.durationMs * 0.8) signal = -0.25;
        }
      }
    }
    return [{ uri: p.uri, title: p.name, artist: p.artist, durationMs: p.durationMs,
      playedAtMs: p.endMs, signal }];
  });
  const lastPlayback = events.filter(e => e.type === 'playback_state_changed' && e.track?.uri && e.playback?.is_playing !== undefined).at(-1);
  const currentUri = lastPlayback?.playback?.is_playing === true &&
    lastPlayback.track?.uri?.startsWith('spotify:track:') && nowMs - lastPlayback.atMs <= STALE_AFTER_MS
    ? lastPlayback.track.uri : undefined;
  // A local podcast/audiobook or empty/censored music capture must not
  // suppress fallback live Spotify context.
  if (!recentPlays.length) return undefined;
  return { recentPlays, currentUri, startMs: latest.startMs, endMs: latest.endMs };
}
