import { describe,it,expect } from 'vitest';
import { indexCompactProfile } from '../../../src/recommendation/compact-profile.ts';
import { createLabTrial,publicLabTrial,rankLab,recordLabVote,summarizeLab } from '../src/recommendation-lab.ts';
import type { ListeningSession,PlaySegment } from '../src/sessionize.ts';

const now=Date.UTC(2026,0,20);
const DAY=86400000;
const a={uri:'spotify:track:AAA',name:'A',artists:['First']};
const b={uri:'spotify:track:BBB',name:'B',artists:['Second']};
const c={uri:'spotify:track:CCC',name:'C',artists:['Third']};
const profile=indexCompactProfile({schemaVersion:1,algorithm:'history-only-v2',asOfMs:now-7*DAY,archiveSha256:'0'.repeat(64),
  observations:2,tracks:[[a.uri,1,1,1],[b.uri,0.5,1,1]],artists:[['first',1,1,1],['second',0.5,1,1]]},now);
const play=(track:typeof a,endMs:number,outcome:PlaySegment['outcome']='completed'):PlaySegment=>({
  uri:track.uri,name:track.name,artist:track.artists[0],startMs:endMs-100000,endMs,listenedMs:outcome==='skipped'?1000:100000,
  outcome,endedBy:'next_track'
});
const session=(segments:PlaySegment[]):ListeningSession=>({startMs:segments[0].startMs,endMs:segments.at(-1)!.endMs,segments,sourceFiles:[]});
describe('recommendation lab',()=>{
  it('keeps the existing history score and applies recent evidence to the challenger only',()=>{
    const result=rankLab([a,b,c,a],profile,[session([play(b,now-DAY),play(b,now-DAY+10000)])],now);
    expect(result).toHaveLength(3);
    expect(result[0].history).toBeGreaterThan(result[1].history);
    expect(result[0].observer).toBe(result[0].history);
    expect(result[1].observer).toBeGreaterThan(result[0].observer);
    expect(result[2].observer).toBe(0);
  });
  it('never learns from a crossing or future session or podcast or censored stop',()=>{
    const podcast={...b,uri:'spotify:episode:XYZ'};
    const rows=[session([play(b,now-DAY),play(b,now+1)]),
      session([play(podcast,now-DAY)]),
      session([{...play(b,now-DAY,'skipped'),endedBy:'session_end'}])];
    expect(rankLab([a,b],profile,rows,now)).toEqual(rankLab([a,b],profile,[],now));
    expect(()=>rankLab([a],profile,[],profile.profile.asOfMs-1)).toThrow();
  });
  it('deduplicates tracks, skips identical choices, blinds arm ordering and preserves votes',()=>{
    const ranked=[{track:c,history:5,observer:5},{track:a,history:4,observer:1},{track:b,history:1,observer:4}];
    const trial=createLabTrial(ranked,now,3,()=>true);
    expect(trial.pairs).toHaveLength(1);
    expect(trial.pairs[0].a.uri).toBe(b.uri);
    expect(trial.pairs[0].b.uri).toBe(a.uri);
    expect(JSON.stringify(publicLabTrial(trial))).not.toContain('aArm');
    const id=trial.pairs[0].id;
    const votes=recordLabVote(trial,[],id,'A');
    expect(recordLabVote(trial,votes,id,'A')).toEqual(votes);
    expect(()=>recordLabVote(trial,votes,id,'B')).toThrow();
    expect(()=>recordLabVote(trial,votes,'invalid','A')).toThrow();
    expect(summarizeLab(trial,votes)).toEqual({pairs:1,judged:1,observer:1,history:0,tie:0,neither:0});
    expect(summarizeLab(trial,recordLabVote(trial,[],id,'neither')).neither).toBe(1);
  });
});
