import { describe, expect, it } from 'vitest';
import { compactProfile } from '../src/compact-profile-export.ts';
import { buildHistoryProfile, parseHistoryPlay, historyValue, artistKey } from '../src/history-preferences.ts';
import { indexCompactProfile, historyOnlyScore, parseCompactProfile } from '../../../src/recommendation/compact-profile.ts';
const now=Date.parse('2026-01-03T00:00:00Z');
const archiveHash='a'.repeat(64);
function play(uri:string,artist:string,at:number,end='trackdone') {
  return parseHistoryPlay({ts:new Date(at).toISOString(),spotify_track_uri:'spotify:track:'+uri,
    master_metadata_track_name:uri,master_metadata_album_artist_name:artist,
    reason_end:end,ms_played:end==='trackdone'?120000:1000})!;
}
describe('compact historical preference snapshot',()=>{
  const a=play('a','Artist A',now-200000);
  const b=play('b','Artist B',now-100000,'fwdbtn');
  const future=play('future','Future',now+1);
  const full=buildHistoryProfile([a,b,future],now,'UTC');
  const compact=compactProfile(full,archiveHash);
  it('preserves the historical component exactly after JSON round trip',()=>{
    const index=indexCompactProfile(JSON.parse(JSON.stringify(compact)),now);
    for(const t of [a.track,b.track,future.track]){
      const expected=0.30*(0.6*historyValue(full.artists.get(artistKey(t.artists[0])))+0.4*historyValue(full.tracks.get(t.uri)));
      expect(historyOnlyScore(t,index).total).toBe(expected);
    }
    expect(historyOnlyScore(future.track,index).total).toBe(0);
  });
  it('omits future observations and extra personal metadata',()=>{
    expect(compact.observations).toBe(2);
    expect(compact.tracks.map(row=>row[0])).not.toContain(future.track.uri);
    expect(Object.keys(compact).sort()).toEqual(['algorithm','archiveSha256','artists','asOfMs','observations','schemaVersion','tracks']);
  });
  it('rejects invalid evidence, duplicate keys, future profiles and unsupported versions',()=>{
    expect(()=>parseCompactProfile({...compact,schemaVersion:2})).toThrow();
    expect(()=>parseCompactProfile({...compact,tracks:[...compact.tracks,compact.tracks[0]]})).toThrow();
    expect(()=>parseCompactProfile({...compact,tracks:[[a.track.uri,100,1,1]]})).toThrow();
    expect(()=>indexCompactProfile(compact,now-1)).toThrow();
  });
});
