import { describe, expect, it } from 'vitest';
import { buildTimeCapsules } from '../../wrapped/src/time-capsules.js';
import type { IRawMusicPlay, IRawPodcastPlay } from '../../wrapped/src/types.js';
const track=(ts:string,title:string,artist:string,ms:number):IRawMusicPlay=>({
 timestampMs:Date.parse(ts), uri:'track:'+title, title, artist, msPlayed:ms, shuffle:null, skipped:null,
 reasonStart:null, reasonEnd:null, source:'archive'
});
const episode=(ts:string,ms:number):IRawPodcastPlay=>({
 timestampMs:Date.parse(ts), uri:'episode:e', episodeTitle:'Example', showName:'Example show', msPlayed:ms,
 reasonStart:null, reasonEnd:null, source:'archive'
});
describe('private listening time capsules',()=>{
 it('groups by Tehran calendar day and only shows real observed tracks',()=>{
  const result=buildTimeCapsules([
   track('2021-01-01T20:45:00Z','A','One',60_000),
   track('2021-01-01T21:00:00Z','A','One',60_000),
   track('2021-01-03T08:00:00Z','B','Two',3_600_000),
   track('2021-01-04T08:00:00Z','C','Three',120_000),
   track('2021-01-04T08:10:00Z','D','Four',120_000)
  ],[episode('2021-01-05T08:00:00Z',1_800_000)]);
  expect(result.map(x=>x.date)).toEqual(['2021-01-02','2021-01-03','2021-01-05','2021-01-04']);
  expect(result[0]).toMatchObject({musicMinutes:2,podcastMinutes:0,tracks:[{title:'A',artist:'One',plays:2,minutes:2}]});
  expect(result[2]).toMatchObject({podcastMinutes:30,tracks:[]});
 });
 it('does not fill missing days or make duplicate capsules',()=>{
  expect(buildTimeCapsules([],[])).toEqual([]);
  expect(buildTimeCapsules([track('2021-01-01T08:00:00Z','A','One',60_000)],[])).toHaveLength(1);
 });
});
