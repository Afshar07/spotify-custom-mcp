import { describe, expect, it } from 'vitest';
import { buildHistoryProfile, historyValue, parseHistoryPlay, similarity } from '../src/history-preferences.ts';
import { rankCandidatesV2 } from '../src/ranking-v2.ts';
import { evaluateHistorical } from '../src/preference-evaluation.ts';

const day=86_400_000;
const start=Date.parse('2026-01-01T10:00:00Z');
const row=(uri:string,artist:string,at:number,end='trackdone',ms=180000,extra:Record<string,unknown>={})=>({
  ts:new Date(at).toISOString(),spotify_track_uri:'spotify:track:'+uri,master_metadata_track_name:uri,
  master_metadata_album_artist_name:artist,reason_end:end,ms_played:ms,...extra
});
const play=(...args:Parameters<typeof row>)=>parseHistoryPlay(row(...args))!;
describe('historical preference experiment',()=>{
  it('uses end reasons rather than inconsistent skipped flags; ignores errors and zero plays',()=>{
    expect(play('a','A',start,'trackdone',100000,{skipped:true}).signal).toBe(1);
    expect(play('a','A',start,'fwdbtn',1000,{skipped:false}).signal).toBe(-1);
    expect(play('a','A',start,'trackerror').weight).toBe(0);
    expect(play('a','A',start,'fwdbtn',0).weight).toBe(0);
    expect(play('a','A',start,'trackdone',100000,{reason_start:'clickrow'}).weight).toBe(1.5);
  });
  it('excludes future history and learns supported positive co-listening',()=>{
    const plays=[play('a','A',start),play('b','B',start+180000),
      play('a','A',start+day),play('b','B',start+day+180000),play('c','C',start+3*day)];
    const profile=buildHistoryProfile(plays,start+2*day,'UTC');
    expect(profile.catalog.map(t=>t.uri)).not.toContain('spotify:track:c');
    expect(historyValue(profile.tracks.get('spotify:track:a'))).toBeGreaterThan(0);
    expect(similarity(profile.artistGraph,'a','b')).toBeGreaterThan(0);
    expect(similarity(profile.artistGraph,'a','c')).toBe(0);
  });
  it('ranks known preference above rejected track and never mutates pool',()=>{
    const a=play('a','A',start), b=play('b','B',start+180000,'fwdbtn',2000);
    const profile=buildHistoryProfile([a,b],start+day,'UTC');
    const pool={tracks:[b.track,a.track],problems:[]};
    const result=rankCandidatesV2(pool,{tracks:[],artists:[]},profile,{nowMs:start+day});
    expect(result[0].uri).toBe(a.track.uri);
    expect(pool.tracks[0].uri).toBe(b.track.uri);
  });
  it('returns no pairwise metric where there are no positive/negative pairs',()=>{
    const result=evaluateHistorical([play('a','A',start),play('a','A',start+2*day)],start+day,'UTC');
    expect(result.v2.pairWeighted).toBeNull();
  });
});
