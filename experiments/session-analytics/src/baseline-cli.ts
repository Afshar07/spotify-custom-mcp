import { writeFileSync } from 'node:fs';
import { readCaptures,toTimeline } from './capture.ts';
import { sessionize } from './sessionize.ts';
import { score } from './scoring.ts';

const [directory,output]=process.argv.slice(2);
if(!directory||!output)throw Error('Expected private capture directory and output path');
const {captures,problems}=readCaptures(directory);
if(problems.length||captures.some(c=>!c.end))throw Error('Invalid or unclosed observer capture');
const sessions=sessionize(toTimeline(captures));
if(!sessions.length)throw Error('No observer sessions');
const asOfMs=Math.max(...sessions.map(s=>s.endMs));
const scores=score(sessions,{nowMs:asOfMs});
// V1 only reads the newest evidence timestamp; preserve values and order.
for(const a of [...scores.tracks,...scores.artists])a.evidence=a.evidence.slice(0,1);
writeFileSync(output,JSON.stringify({schemaVersion:1,algorithm:'observer-v1',asOfMs,sessions:sessions.length,scores}),{flag:'wx',mode:0o600});
console.log(JSON.stringify({sessions:sessions.length,asOfMs,tracks:scores.tracks.length,artists:scores.artists.length}));
