import { describe, expect, it } from 'vitest';
import type { RawEvent } from '../src/model.ts';
import { reconstruct, type ISourceCapture } from '../src/reconstruct.ts';
const base = 1_800_000_000_000;
const track = 'spotify:episode:test';
function source(id: 'a' | 'b' | 'c', rows: [number, number, boolean?, string?, boolean?, string?][]): ISourceCapture {
  const events = rows.map(([time,pos,playing=true,uri=track,receiptOnly=false,album='a'], i):RawEvent=>({
    kind:'playback_event', session_id:id, seq:i+1, type:'playback_state_changed',
    received_at_ms:base+time+10, ...(!receiptOnly?{posted_at_ms:base+time}:{}),
    track:{uri}, playback:{is_playing:playing,position_ms:pos}, raw:{id:uri,albumId:album},
  }));
  return {sha256:id.repeat(64),capture:{file:id,
    header:{kind:'session_header',session_id:id,schema:'spotify.playback-event',schema_version:1,
      started_at_ms:base,zone_id:'Asia/Tehran',device:{model:id}},events}};
}
describe('cross-capture dry run',()=>{
  it('joins a well-supported play but never credits the blind interval',()=>{
    const r=reconstruct([source('a',[[0,0],[10000,10000]]),source('b',[[35000,35000],[45000,45000]])],5);
    expect(r.sessions).toHaveLength(1);
    expect(r.sessions[0].captureIds).toEqual(['a','b']);
    expect(r.sessions[0].startTimezone).toBe('Asia/Tehran');
    const [p]=r.sessions[0].plays;
    expect(r.sessions[0].plays).toHaveLength(1);
    expect(p.estimatedListenedMs).toBe(20000);
    expect(p.spans.every(s=>s.from.captureId===s.to.captureId)).toBe(true);
    expect(p.observations).toHaveLength(4);
  });
  it('keeps tracks separate across a short gap and a device change',()=>{
    const r=reconstruct([source('a',[[0,0]]),source('b',[[20000,0,true,'spotify:track:next']])],5);
    expect(r.sessions).toHaveLength(1);
    expect(r.sessions[0].plays.map(p=>p.contentType)).toEqual(['podcast','music']);
  });
  it('records a paused episode resume as two plays, not uninterrupted playback',()=>{
    const r=reconstruct([source('a',[[0,0],[2000,2000,false]]),source('b',[[70000,2500]])],5);
    const [first,second]=r.sessions[0].plays;
    expect(second.resumedFromPlayId).toBe(first.id);
    expect(first.estimatedListenedMs+second.estimatedListenedMs).toBe(2000);
  });
  it('marks a same-item boundary uncertain when progress cannot support continuity',()=>{
    const r=reconstruct([source('a',[[0,10000]]),source('b',[[30000,2000]])],5);
    const [first,second]=r.sessions[0].plays;
    expect(second.uncertainPreviousPlayId).toBe(first.id);
  });
  it('uses active evidence, not idle snapshots, with all three inactivity thresholds',()=>{
    const inputs=[source('a',[[0,0],[290000,0,false]]),source('b',[[450000,0]]),source('c',[[1650000,0]])];
    expect(([5,15,30] as const).map(m=>reconstruct(inputs,m).sessions.length)).toEqual([3,2,1]);
  });
  it('uses a receipt fallback without crediting its interval',()=>{
    const r=reconstruct([source('a',[[0,0],[10000,10000,true,track,true]])],5);
    expect(r.receivedTimeFallbacks).toHaveLength(1);
    expect(r.sessions[0].plays[0].estimatedListenedMs).toBe(0);
  });
  it('retains both source refs for exact duplicates and quarantines conflicting snapshots',()=>{
    const a=source('a',[[0,0]]);
    const b=source('b',[[0,0]]);
    const c=source('c',[[0,0,true,track,false,'different-album']]);
    expect(reconstruct([a,b],5).sessions[0].plays[0].observations).toHaveLength(2);
    const r=reconstruct([a,b,c],5);
    expect(r.deduplicated).toHaveLength(1);
    expect(r.ambiguous).toHaveLength(3);
    expect(r.sessions).toHaveLength(0);
  });
  it('counts explicit rewind replay and play-to-pause time without overstating episode progress',()=>{
    const r=reconstruct([source('a',[
      [0,0],[60000,60000],[60000,45000],[70000,55000],[70000,40000],
      [80000,50000],[80000,35000],[90000,45000,false],[105000,45000],[135000,75000],
    ])],15);
    const [p]=r.sessions[0].plays;
    expect(p.estimatedListenedMs).toBe(120000);
    expect(p.netPositionChangeMs).toBe(75000);
    expect(r.backwardPositionJumps.map(x=>x.positionDeltaMs)).toEqual([-15000,-15000,-15000]);
    expect(r.uncertainIntervals).toEqual([]);
  });
  it('preserves a sparse fifteen-second mismatch without guessing a rewind or pause',()=>{
    const r=reconstruct([source('a',[[0,0],[60000,45000]])],15);
    expect(r.sessions[0].plays[0]).toMatchObject({estimatedListenedMs:0,netPositionChangeMs:45000});
    expect(r.uncertainIntervals).toMatchObject([{wallMs:60000,reason:'position-clock-mismatch'}]);
    expect(r.backwardPositionJumps).toEqual([]);
  });
  it('keeps short faster-than-clock intervals uncertain and excludes blind gap accounting',()=>{
    const speed=reconstruct([source('a',[[0,0],[8000,16000]])],15);
    expect(speed.sessions[0].plays[0].estimatedListenedMs).toBe(0);
    expect(speed.uncertainIntervals).toMatchObject([{wallMs:8000,reason:'position-clock-mismatch'}]);
    const gap=reconstruct([source('a',[[0,0],[10000,10000]]),source('b',[[35000,35000],[45000,45000]])],5);
    expect(gap.uncertainIntervals).toMatchObject([{wallMs:25000,reason:'capture-gap'}]);
  });
  it('does not count the known paused gap, and does not let unaligned pauses prolong a session',()=>{
    const r=reconstruct([source('a',[[0,0],[20000,20000,false],[35000,20000],[45000,30000]])],5);
    expect(r.sessions[0].plays[0].estimatedListenedMs).toBe(30000);
    expect(r.uncertainIntervals).toEqual([]);
    const late=reconstruct([source('a',[[0,0],[295000,0,false],[310000,0]])],5);
    expect(late.sessions).toHaveLength(2);
    expect(late.uncertainIntervals).toMatchObject([{wallMs:295000,reason:'position-clock-mismatch'}]);
  });
  it('does not attribute position changes between distinct sessions to either play',()=>{
    const r=reconstruct([source('a',[[0,1000],[600000,16000]])],5);
    expect(r.sessions).toHaveLength(2);
    expect(r.sessions.flatMap(x=>x.plays).map(x=>x.netPositionChangeMs)).toEqual([0,0]);
    expect(r.uncertainIntervals).toMatchObject([{wallMs:600000,reason:'position-clock-mismatch'}]);
  });
  it('is deterministic with reordered and repeated source files',()=>{
    const a=source('a',[[0,0]]),b=source('b',[[2000,2000]]);
    expect(reconstruct([a,b,a],15)).toEqual(reconstruct([b,a],15));
    expect(reconstruct([a,b],15).runId).not.toBe(reconstruct([a,b],5).runId);
  });
  it('does not bridge across a missing playback state',()=>{
    const a=source('a',[[0,0]]);
    a.capture.events.push({
      kind:'playback_event', session_id:'a', seq:2, type:'playback_state_changed',
      received_at_ms:base+10010, posted_at_ms:base+10000,
      track:{uri:track}, playback:{position_ms:10000}, raw:{id:track,albumId:'a'},
    });
    const b=source('b',[[20000,20000]]);
    const r=reconstruct([a,b],5);
    expect(r.sessions[0].plays).toHaveLength(2);
    const [first,second]=r.sessions[0].plays;
    expect(second.uncertainPreviousPlayId).toBe(first.id);
    expect(first.estimatedListenedMs+second.estimatedListenedMs).toBe(0);
  });
  it('does not bridge across a missing position',()=>{
    const a=source('a',[[0,0]]);
    a.capture.events.push({
      kind:'playback_event', session_id:'a', seq:2, type:'playback_state_changed',
      received_at_ms:base+10010, posted_at_ms:base+10000,
      track:{uri:track}, playback:{is_playing:true}, raw:{id:track,albumId:'a'},
    });
    const b=source('b',[[20000,20000]]);
    const r=reconstruct([a,b],5);
    expect(r.sessions[0].plays).toHaveLength(2);
    expect(r.sessions[0].plays[1].uncertainPreviousPlayId).toBe(r.sessions[0].plays[0].id);
  });
  it('bumps the reconstruction version so new output is distinguishable',()=>{
    expect(reconstruct([source('a',[[0,0]])],5).version).toBe('cross-capture-v3-preview');
  });
});
