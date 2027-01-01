import { describe, expect, it } from 'vitest';
import { observerLiveSessionSchema, observerSessionContext } from '../../worker/observer-live-session.js';

const now = Date.parse('2026-12-30T10:00:00Z');
const song = (id: string, artist = 'Fixture Artist') => ({ uri: 'spotify:track:' + id.repeat(22), name: 'Track ' + id, artist, duration_ms: 180_000 });
const event = (seq: number, at: number, id: string, position_ms: number, is_playing = true) => ({
  seq, type: 'playback_state_changed' as const, received_at_ms: at, posted_at_ms: at,
  track: song(id), playback: {position_ms, is_playing},
});
function snapshot(events: ReturnType<typeof event>[]) {
  return observerLiveSessionSchema.parse({version: 1, capturedAtMs: now, events});
}

describe('active Observer context', () => {
  it('uses only the latest real session, preserves a confirmed skip and accepted listen', () => {
    const context = observerSessionContext(snapshot([
      event(1, now-40*60_000, 'a', 0),
      event(2, now-7*60_000, 'b', 0),
      event(3, now-7*60_000+12_000, 'b', 12_000),
      event(4, now-7*60_000+15_000, 'c', 0),
      event(5, now-7*60_000+185_000, 'c', 170_000),
      event(6, now-3*60_000, 'd', 0),
    ]), now);
    expect(context?.recentPlays.map(p=>p.uri)).toEqual(['b','c','d'].map(s=>song(s).uri));
    expect(context?.recentPlays[0]?.signal).toBe(-0.5);
    expect(context?.recentPlays[1]?.signal).toBe(1);
    expect(context?.recentPlays[2]?.signal).toBe(0);
    expect(context?.currentUri).toBe(song('d').uri);
  });

  it('handles actual native MediaSession position timestamps without changing archived clock semantics', () => {
    const a = event(1, now-120_000, 'a', 0);
    const b = event(2, now-60_000, 'b', 0);
    const observations = [a,b].map(({posted_at_ms,...e}) => ({
      ...e, source:'media_session' as const, position_observed_at_ms: posted_at_ms,
    }));
    const s = observerLiveSessionSchema.parse({version:1,capturedAtMs:now,events:observations});
    const context = observerSessionContext(s, now);
    expect(context?.recentPlays[0]?.signal).toBeGreaterThan(0.15);
    expect(context?.recentPlays[0]?.signal).toBeLessThan(0.7);
    expect(context?.recentPlays[1]?.signal).toBe(0);
  });

  it('does not fabricate positive/negative time from a receipt clock, seek, or stale capture', () => {
    const events = [event(1,now-120_000,'a',0),event(2,now-110_000,'a',150_000),event(3,now-100_000,'b',0)];
    const noClock = events.map(({posted_at_ms,...e})=>e);
    const s = observerLiveSessionSchema.parse({version:1,capturedAtMs:now,events:noClock});
    expect(observerSessionContext(s,now)?.recentPlays.every(p=>p.signal===0)).toBe(true);
    expect(observerSessionContext(snapshot([event(1,now-18*60_000,'a',0)]),now)).toBeUndefined();
    expect(observerSessionContext({...s,capturedAtMs:now-5*60_000},now)).toBeUndefined();
  });

  it('rejects malformed snapshots, raw extras, duplicate sequence and oversized lists', () => {
    const e = event(1,now-2000,'a',0);
    const base = {version:1,capturedAtMs:now};
    expect(observerLiveSessionSchema.safeParse({...base,events:[e,e]}).success).toBe(false);
    expect(observerLiveSessionSchema.safeParse({...base,events:[{...e,raw:{token:'fixture'}}]}).success).toBe(false);
    expect(observerLiveSessionSchema.safeParse({...base,events:Array.from({length:65},(_,i)=>({...e,seq:i+1}))}).success).toBe(false);
    expect(observerLiveSessionSchema.safeParse({...base,events:[{...e,track:{...e.track,uri:'https://example.test'}}]}).success).toBe(false);
  });
});
