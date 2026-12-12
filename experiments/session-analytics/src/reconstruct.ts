import { createHash } from 'node:crypto';
import type { Capture, RawEvent, TimelineEvent } from './model.ts';
import { continuityToleranceMs, resolvePlayback, resolveTrack } from './sessionize.ts';

export const RECONSTRUCTION_VERSION = 'cross-capture-v3-preview';
export type InactivityMinutes = 5 | 15 | 30;
export interface ISourceCapture { sha256: string; capture: Capture }
export interface IEventRef { captureId: string; seq: number; sourceSha256: string }
interface IObservation {
  event: TimelineEvent;
  refs: IEventRef[];
  conflict: boolean;
  position?: number;
  playing?: boolean;
  track: NonNullable<ReturnType<typeof resolveTrack>> | null;
}
export interface IReconstructedPlay {
  id: string;
  spotifyUri?: string;
  contentType: 'music' | 'podcast' | 'audiobook' | 'unknown';
  startMs: number;
  endMs: number;
  estimatedListenedMs: number;
  /** Signed content-position movement across reliable observations of this play, including seeks. */
  netPositionChangeMs: number;
  resumedFromPlayId?: string;
  uncertainPreviousPlayId?: string;
  spans: { from: IEventRef; to: IEventRef; estimatedMs: number }[];
  observations: IEventRef[];
}
export interface IReconstructedSession {
  id: string;
  startedAtMs: number;
  lastActiveAtMs: number;
  startTimezone?: string;
  captureIds: string[];
  plays: IReconstructedPlay[];
}
type UncertainReason = 'capture-gap' | 'interrupted-evidence' | 'receipt-clock' | 'item-change' |
  'missing-position' | 'position-clock-mismatch';
interface IUncertainInterval {
  from: IEventRef;
  to: IEventRef;
  wallMs: number;
  reason: UncertainReason;
}
interface IPositionJump {
  from: IEventRef;
  to: IEventRef;
  positionDeltaMs: number;
}
const PLAY_SEAM_MS = 120_000;
const SEAM_TOLERANCE_MS = 5_000;
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sortedEntries = (v: Record<string,string>) => Object.entries(v).sort(([a],[b]) => compare(a,b));
const value = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const validInstant = (n: unknown): n is number => value(n) && n > 0;
function matches(a: IObservation, b: IObservation) {
  const x = a.track, y = b.track;
  if (!x || !y) return false;
  if (!x.uri || !y.uri) return x.key === y.key && Boolean(x.name && x.artist);
  return x.uri === y.uri && (!x.name || !y.name || x.name === y.name) &&
    (!x.artist || !y.artist || x.artist === y.artist);
}
const sharedCapture = (a: IObservation, b: IObservation) =>
  a.refs.find(x => b.refs.some(y => x.sourceSha256 === y.sourceSha256));
const inferType = (uri?: string) =>
  /^spotify:(track|local):/.test(uri ?? '') ? 'music' :
    uri?.startsWith('spotify:episode:') ? 'podcast' :
      uri?.startsWith('spotify:chapter:') ? 'audiobook' : 'unknown';

function equivalenceFields(e: RawEvent) {
  return [e.track?.uri, e.track?.name, e.track?.artist, e.track?.album, e.track?.duration_ms,
    e.playback?.is_playing, e.playback?.position_ms, sortedEntries(e.raw ?? {})];
}

function normalize(sources: ISourceCapture[]) {
  const droppedStale: IEventRef[] = [];
  const keyed = new Map<string,IObservation>();
  const buckets = new Map<string,IObservation[]>();
  const observations: IObservation[] = [];
  for (const {sha256, capture} of sources) {
    for (const e of capture.events) {
      const ref = {captureId: capture.header.session_id, seq: e.seq, sourceSha256: sha256};
      if (!validInstant(e.received_at_ms)) throw Error('Invalid Observer receipt timestamp');
      const hasPosted = validInstant(e.posted_at_ms);
      const atMs = hasPosted ? e.posted_at_ms! : e.received_at_ms;
      if (hasPosted && atMs < capture.header.started_at_ms - SEAM_TOLERANCE_MS) {
        droppedStale.push(ref);
        continue;
      }
      const event: TimelineEvent = {
        file: sha256, sessionId: ref.captureId, seq: ref.seq, type: e.type, atMs, usedReceivedAt: !hasPosted,
        ...(e.track ? {track:e.track}:{}), ...(e.playback ? {playback:e.playback}:{}), raw:e.raw ?? {},
      };
      const track = resolveTrack(event);
      const p = resolvePlayback(event);
      const bucket = hasPosted && e.type === 'playback_state_changed' ? JSON.stringify([atMs,e.type]) : null;
      const strong = hasPosted && Object.keys(event.raw).some(k => k !== 'timeSent') &&
        Boolean(track?.uri) && (e.type === 'playback_state_changed' || e.type === 'metadata_changed');
      const key = strong ? JSON.stringify([atMs,e.type,equivalenceFields(e)]) : null;
      const existing = key && keyed.get(key);
      if (existing) { existing.refs.push(ref); continue; }
      const observation: IObservation = {
        event, refs:[ref], conflict:false, track,
        ...(value(p?.position_ms) ? {position:p.position_ms}:{}),
        ...(p?.is_playing != null ? {playing:p.is_playing}:{}),
      };
      observations.push(observation);
      if (key) keyed.set(key,observation);
      if (bucket) {
        const list = buckets.get(bucket) ?? [];
        list.push(observation); buckets.set(bucket,list);
      }
    }
  }
  for (const bucket of buckets.values()) {
    // At a shared posted instant, incompatible playback snapshots from different captures
    // are not ordered by the arbitrary file tie-breaker or allowed to credit a span.
    if (bucket.length > 1 && new Set(bucket.flatMap(x=>x.refs.map(y=>y.sourceSha256))).size > 1) {
      for (const x of bucket) x.conflict = true;
    }
  }
  observations.sort((a,b)=>a.event.atMs-b.event.atMs || compare(a.event.file,b.event.file) || a.event.seq-b.event.seq);
  return { observations, droppedStale };
}

/** Offline only: returns derived rows and provenance; never writes captures or databases. */
export function reconstruct(supplied: readonly ISourceCapture[], inactivityMinutes: InactivityMinutes) {
  if (![5,15,30].includes(inactivityMinutes)) throw Error('Choose a 5, 15, or 30 minute inactivity window');
  const byHash = new Map<string,ISourceCapture>();
  for (const source of supplied) {
    if (!/^[a-f0-9]{64}$/.test(source.sha256)) throw Error('Invalid source SHA-256');
    byHash.set(source.sha256,source);
  }
  const sources = [...byHash.values()].sort((a,b) => compare(a.sha256,b.sha256));
  const runId = sha([RECONSTRUCTION_VERSION,inactivityMinutes,sources.map(x=>x.sha256)]);
  const zones = new Map(sources.map(x=>[x.sha256,x.capture.header.zone_id]));
  const { observations, droppedStale } = normalize(sources);
  const sessions: IReconstructedSession[] = [];
  const uncertainIntervals: IUncertainInterval[] = [];
  const backwardPositionJumps: IPositionJump[] = [];
  let session: IReconstructedSession | undefined;
  let play: IReconstructedPlay | undefined;
  let previous: IObservation | undefined;
  let evidenceInterrupted = false;
  const idleMs = inactivityMinutes * 60_000;

  for (const current of observations) {
    const {event, track, playing, position, refs} = current;
    if (current.conflict || (event.type === 'playback_state_changed' && !track)) {
      evidenceInterrupted = true;
      continue;
    }
    // Metadata can reveal a contradiction, but metadata and paused snapshots
    // never start a play or extend the session's active clock.
    if (event.type !== 'playback_state_changed') {
      if (play && track && previous && !matches(previous,current)) evidenceInterrupted = true;
      continue;
    }
    if (!track || playing == null) {
      // A missing track or playback state is a gap in evidence: never bridge
      // or credit across it, and keep the surrounding interval uncertain.
      evidenceInterrupted = true;
      continue;
    }
    const now = event.atMs;
    const dt = previous ? now - previous.event.atMs : 0;
    const dp = position != null && previous?.position != null ? position - previous.position : undefined;
    const source = previous && sharedCapture(previous,current);
    const same = previous && matches(previous,current);
    const clean = previous && !evidenceInterrupted && !previous.event.usedReceivedAt && !event.usedReceivedAt;
    const progress = Boolean(clean && same && previous?.playing && dp != null && dp > 0 && dt > 0);
    // A fixed 10-second tolerance alone can mistake a short seek or 2× playback
    // for a normal interval. Cap it relative to the span, with a small jitter floor.
    const tolerance = continuityToleranceMs(dt);
    const consistent = progress && Math.abs(dp! - dt) <= tolerance;
    const supported = Boolean(source && consistent);
    const longGap = !session || (now - session.lastActiveAtMs > idleMs && !(source && consistent));

    // Time and position are separate: a known pause can close a supported
    // interval, and a visible backward movement isn't negative listening time.
    // Always retain a wall-time interval that cannot be assigned; a different
    // source makes it a blind gap, even if positions suggest the same play.
    if (previous?.playing && dt > 0 && !supported) {
      const reason: UncertainReason = !source ? 'capture-gap' :
        evidenceInterrupted ? 'interrupted-evidence' :
          !same ? 'item-change' :
            !clean ? 'receipt-clock' :
              dp == null ? 'missing-position' : 'position-clock-mismatch';
      uncertainIntervals.push({from:source ?? previous.refs[0],to:source
        ? refs.find(ref=>ref.sourceSha256===source.sourceSha256)! : refs[0],wallMs:dt,reason});
    }
    if (play && previous && source && same && clean) {
      const to = refs.find(ref=>ref.sourceSha256===source.sourceSha256)!;
      if (dp != null && (!playing || !longGap)) {
        play.netPositionChangeMs += dp;
        if (dp < 0 && previous.playing && playing) {
          backwardPositionJumps.push({from:source,to,positionDeltaMs:dp});
        }
      }
      if (supported) {
        const estimate = Math.min(dp!,dt);
        play.estimatedListenedMs += estimate;
        play.spans.push({from:source,to,estimatedMs:estimate});
        play.endMs=now;
        if (session) session.lastActiveAtMs=now;
      }
    }
    if (!playing) {
      if (play && same && !evidenceInterrupted) play.observations.push(...refs);
      else play=undefined;
      previous=current;
      evidenceInterrupted=false;
      continue;
    }
    const bridged = !source && Boolean(track.uri) && progress && dt <= PLAY_SEAM_MS &&
      Math.abs(dp! - dt) <= Math.min(SEAM_TOLERANCE_MS,tolerance);
    const previousPlay = play;
    if (longGap) {
      const zone = zones.get(refs[0].sourceSha256);
      session = {
        id:sha([runId,'session',refs[0]]),startedAtMs:now,lastActiveAtMs:now,
        ...(zone?{startTimezone:zone}:{}),captureIds:[],plays:[],
      };
      sessions.push(session);
    }
    if (!session) throw Error('Cannot start a play without a session');
    const resume = !longGap && !source && Boolean(track.uri) && clean && same && previous?.playing === false &&
      dt > 0 && dt <= PLAY_SEAM_MS && dp != null && Math.abs(dp) <= SEAM_TOLERANCE_MS;
    if (longGap || !play || !same || evidenceInterrupted || (!source && !bridged)) {
      play = {
        id:sha([runId,'play',refs[0]]), ...(track.uri ? {spotifyUri:track.uri}:{}),
        contentType:inferType(track.uri), startMs:now,endMs:now,estimatedListenedMs:0,netPositionChangeMs:0,spans:[],observations:[],
        ...(resume && previousPlay ? {resumedFromPlayId:previousPlay.id} :
          !longGap && !source && Boolean(track.uri) && same && previousPlay ? {uncertainPreviousPlayId:previousPlay.id}:{}),
      };
      session.plays.push(play);
    }
    play.observations.push(...refs);
    play.endMs=now;
    session.lastActiveAtMs=now;
    previous=current;
    evidenceInterrupted=false;
  }
  for (const s of sessions) s.captureIds = [...new Set(s.plays.flatMap(p=>p.observations.map(o=>o.captureId)))].sort(compare);
  return {
    runId,version:RECONSTRUCTION_VERSION,inactivityMinutes,sessions,droppedStale,
    uncertainIntervals,backwardPositionJumps,
    deduplicated:observations.flatMap(o=>o.refs.length>1 ? [o.refs]:[]),
    ambiguous:observations.filter(o=>o.conflict).flatMap(o=>o.refs),
    receivedTimeFallbacks:observations.filter(o=>o.event.usedReceivedAt).flatMap(o=>o.refs),
  };
}
