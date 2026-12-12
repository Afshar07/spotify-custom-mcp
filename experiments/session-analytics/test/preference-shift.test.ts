import { describe, expect, it } from 'vitest';
import { detectPreferenceShift } from '../src/preference-shift.ts';
import type { PlaySegment } from '../src/sessionize.ts';

function play(artist:string, outcome:PlaySegment['outcome'], endedBy:PlaySegment['endedBy']='next_track'):PlaySegment {
  return {artist,startMs:0,endMs:180000,listenedMs:outcome==='completed'?180000:1000,outcome,endedBy};
}
const earlier=[play('A','completed'),play('A','completed'),play('A','completed')];
describe('preference shift',()=>{
  it('requires sustained rejection of a previously accepted artist and new completions',()=>{
    const recent=[play('A','skipped'),play('B','completed'),play('A','skipped'),play('C','completed'),play('C','completed')];
    const shift=detectPreferenceShift([...earlier,...recent]);
    expect(shift.detected).toBe(true);
    expect(shift.rejectedEarlier).toBe(2);
    expect(shift.acceptedEmerging).toBe(3);
  });
  it('does not react to an isolated skip or one new artist completion',()=>{
    const recent=[play('A','skipped'),play('B','completed'),play('A','completed'),play('A','completed'),play('A','completed')];
    expect(detectPreferenceShift([...earlier,...recent]).detected).toBe(false);
  });
  it('does not turn session end into rejection',()=>{
    const recent=[play('A','skipped','session_end'),play('A','skipped','session_end'),play('B','completed'),play('B','completed'),play('C','completed')];
    expect(detectPreferenceShift([...earlier,...recent]).detected).toBe(false);
  });
  it('filters sustained-forward (unknown) segments out of the shift windows',()=>{
    const sustained=(artist:string):PlaySegment=>({artist,startMs:0,endMs:180000,listenedMs:120000,outcome:'unknown',endedBy:'next_track'});
    const accepted=[play('A','completed'),play('A','completed'),play('A','completed'),play('A','completed'),play('A','completed')];
    const recent=[sustained('A'),sustained('A'),play('B','completed'),play('C','completed'),play('C','completed')];
    const shift=detectPreferenceShift([...accepted,...recent]);
    expect(shift.rejectedEarlier).toBe(0);
    expect(shift.detected).toBe(false);
  });
});
