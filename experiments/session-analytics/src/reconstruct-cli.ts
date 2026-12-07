import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readCapture } from './capture.ts';
import { reconstruct, type ISourceCapture } from './reconstruct.ts';

const directory = process.argv[2];
if (!directory || process.argv.length !== 3) {
  console.error('Usage: node experiments/session-analytics/src/reconstruct-cli.ts <private-capture-directory>');
  process.exit(2);
}
const sources: ISourceCapture[] = [];
let rejected = 0;
for (const name of readdirSync(directory).filter(name=>name.endsWith('.ndjson')).sort()) {
  const path = join(directory,name);
  const bytes = readFileSync(path);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const capture = readCapture(path,hash);
  if (typeof capture === 'string') { rejected++; continue; }
  sources.push({sha256:hash,capture});
}
if (!sources.length || rejected) {
  console.error(JSON.stringify({message:'Not all captures could be read; refusing a partial replay',rejected}));
  process.exit(1);
}
console.log(JSON.stringify([5,15,30].map(m=>{
  const result = reconstruct(sources,m as 5|15|30);
  const plays = result.sessions.flatMap(s=>s.plays);
  return {
    inactivityMinutes:m, runId:result.runId, captures:new Set(sources.map(x=>x.sha256)).size,
    sessions:result.sessions.length, multiCaptureSessions:result.sessions.filter(s=>s.captureIds.length>1).length,
    plays:plays.length, multiCapturePlays:plays.filter(p=>new Set(p.observations.map(o=>o.captureId)).size>1).length,
    resumeLinks:plays.filter(p=>p.resumedFromPlayId).length, uncertainLinks:plays.filter(p=>p.uncertainPreviousPlayId).length,
    estimatedListenedMs:plays.reduce((n,p)=>n+p.estimatedListenedMs,0),
    podcastNetPositionChangeMs:plays.filter(p=>p.contentType==='podcast').reduce((n,p)=>n+p.netPositionChangeMs,0),
    uncertainWithinCaptureWallMs:result.uncertainIntervals.filter(x=>x.reason!=='capture-gap').reduce((n,x)=>n+x.wallMs,0),
    excludedCaptureGapWallMs:result.uncertainIntervals.filter(x=>x.reason==='capture-gap').reduce((n,x)=>n+x.wallMs,0),
    uncertainByReason:Object.fromEntries([...new Set(result.uncertainIntervals.map(x=>x.reason))].sort().map(reason=>{
      const intervals=result.uncertainIntervals.filter(x=>x.reason===reason);
      return [reason,{count:intervals.length,wallMs:intervals.reduce((n,x)=>n+x.wallMs,0)}];
    })),
    observedBackwardJumps:result.backwardPositionJumps.length,
    recognizedIntervals:plays.reduce((n,p)=>n+p.spans.length,0),
    stale:result.droppedStale.length, duplicateGroups:result.deduplicated.length,
    conflicts:result.ambiguous.length, receiptFallbacks:result.receivedTimeFallbacks.length,
  };
}),null,2));
