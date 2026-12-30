import { describe, expect, it } from 'vitest';
import { buildEngineProfileV3, roundTripCompactProfileV3 } from '../../src/recommendation/v3/profile-io.js';
import { recordingUri } from '../../src/recommendation/v3/recording-identity.js';
import { rankMusicCandidates } from '../../src/recommendation/v3/music-ranker.js';
import { snapshotKey } from '../../src/recommendation/v3/refresh-contract.js';
import type { IMusicInteraction } from '../../src/recommendation/v3/types.js';

const now=Date.UTC(2026,11,20);
const code='USUM71211793';
const uri=(id:string)=>'spotify:track:'+id;
const play=(id:string,title='Song',artist='Artist',isrc?:string,durationMs=225146,offset=0):IMusicInteraction=>({
  uri:uri(id), title, artist, isrc, durationMs, timestampMs:now+offset, msPlayed:durationMs,
  source:'archive', reasonEnd:'trackdone',
});
describe('recording identity',()=>{
  it('aggregates 4 releases without dropping events; compact alias lookup prevents familiar deep-cut boost',()=>{
    const events=Array.from({length:40},(_,i)=>play('old'+(i%3),'Song','Artist',code,225146,i*600000))
      .concat(play('recent','Song','Artist',code,225146,42*600000));
    const built=buildEngineProfileV3(events,[],{asOfMs:now+45*600000});
    const profile=roundTripCompactProfileV3(built).profile;
    expect(profile.music.totalInteractions).toBe(41);
    expect(profile.music.uniqueTracks).toBe(1);
    expect(profile.music.tracks[uri('recent')]).toMatchObject({playCount:41,acceptedCount:41});
    expect(profile.music.recordingIdentity?.aliasToUri[uri('old1')]).toBe(uri('recent'));
    expect(recordingUri(profile.music,{uri:uri('unheardEdition'),title:'Other title',artist:'Artist',isrc:code})).toBe(uri('recent'));
    const candidates=[{uri:uri('recent'),title:'Song',artist:'Artist',isrc:code},
      {uri:uri('old1'),title:'Song',artist:'Artist',isrc:code},
      {uri:uri('unheard'),title:'New Song',artist:'Artist'}];
    const deep=rankMusicCandidates(profile,{candidates,mode:'deep_cuts',nowMs:now+60*600000});
    expect(deep.recommendations.map(x=>x.candidate.uri)).toEqual([uri('unheard')]);
    const adaptive=rankMusicCandidates(profile,{candidates,mode:'adaptive',nowMs:now+60*600000});
    expect(adaptive.recommendations.some(x=>x.reasons.some(r=>r.includes('41 completed/sustained listens')))).toBe(true);
    const excluded=rankMusicCandidates(profile,{candidates,mode:'adaptive',currentlyPlayingUri:uri('old2'),nowMs:now+60*600000});
    expect(excluded.recommendations.map(x=>x.candidate.uri)).toEqual([uri('unheard')]);
  });
  it('keeps same-title conflicting ISRCs, durations, distinct artists and version qualifiers separate',()=>{
    const events=[play('one','Song','Artist',code),play('two','Song','Artist','USUM71211794'),
      play('unknown','Song','Artist'),play('live','Song - Live'),play('remix','Song - Remix'),
      play('different','Song','Another'),play('short','Other Song','Artist',undefined,80000),
      play('long','Other Song','Artist',undefined,180000)];
    const profile=roundTripCompactProfileV3(buildEngineProfileV3(events,[],{})).profile;
    expect(profile.music.uniqueTracks).toBe(8);
    expect(recordingUri(profile.music,{uri:uri('new'),title:'Song',artist:'Artist'})).toBeUndefined();
    expect(recordingUri(profile.music,{uri:uri('new'),title:'Other Song',artist:'Artist'})).toBeUndefined();
  });
  it('uses exact metadata as a conservative fallback but never invents a verified code',()=>{
    const profile=roundTripCompactProfileV3(buildEngineProfileV3([
      play('x','Song','Artist',undefined,225000),play('y',' song ','ARTIST',undefined,225900,600000),
      play('live','Song - Live','Artist',undefined,225000)],[],{})).profile;
    expect(profile.music.uniqueTracks).toBe(2);
    expect(profile.music.recordingIdentity?.isrcToUri).toEqual({});
    expect(recordingUri(profile.music,{uri:uri('unknown'),title:'Song',artist:'Artist',durationMs:225000})).toBe(uri('y'));
    expect(recordingUri(profile.music,{uri:uri('unknown'),title:'Song',artist:'Artist',durationMs:80000})).toBeUndefined();
  });
  it('does not merge names without duration evidence; infers archive duration from repeated completions',()=>{
    const x={...play('a'),durationMs:undefined,msPlayed:200000};
    const y={...play('b'),durationMs:undefined,msPlayed:200100};
    expect(buildEngineProfileV3([x,y],[],{}).music.uniqueTracks).toBe(2);
    const events=[x,y,{...x,timestampMs:now+600000},{...y,timestampMs:now+1200000}];
    const p=roundTripCompactProfileV3(buildEngineProfileV3(events,[],{})).profile;
    expect(p.music.uniqueTracks).toBe(1);
    expect(p.music.tracks[uri('b')]?.playCount).toBe(4);
  });
  it('rebuild fingerprint changes even if listening source hashes do not',()=>{
    const state={archiveDigest:'a'.repeat(64),runId:'b'.repeat(64)};
    expect(snapshotKey({...state,identityDigest:'c'.repeat(64)})).not.toBe(snapshotKey(state));
  });
});
