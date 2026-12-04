import { readPreferenceHistory, buildHistoryProfile } from './history-preferences.ts';
import { readCaptures, toTimeline } from './capture.ts';
import { sessionize } from './sessionize.ts';
import { score } from './scoring.ts';
import { loadPool } from './candidates.ts';
import { rankCandidatesV2 } from './ranking-v2.ts';
import { evaluateHistorical, evaluateObserver } from './preference-evaluation.ts';

import { exportCompactProfile } from './compact-profile-export.ts';

const [command,archive,timeZone,arg1,arg2,arg3]=process.argv.slice(2);
if (!command || !archive || !timeZone) throw new Error('Usage: preference-cli.ts historical ARCHIVE TIME_ZONE CUTOFF_ISO | observer ARCHIVE TIME_ZONE CAPTURES | rank ARCHIVE TIME_ZONE CAPTURES POOL.json');
if(command==='publish-profile') {
  const cutoff=Date.parse(arg1 ?? '');
  if(!Number.isFinite(cutoff) || !arg2 || !arg3) throw new Error('Expected cutoff, verified archive digest and private output path');
  console.log(JSON.stringify(exportCompactProfile(archive,cutoff,arg2,arg3)));
} else {
const plays=readPreferenceHistory(archive);
if(command==='historical'){
  const cutoff=Date.parse(arg1 ?? '');
  if(!Number.isFinite(cutoff)) throw new Error('Expected ISO cutoff');
  console.log(JSON.stringify(evaluateHistorical(plays,cutoff,timeZone),null,2));
}else if(command==='observer'||command==='rank'){
  if(!arg1) throw new Error('Expected capture directory');
  const {captures,problems}=readCaptures(arg1);
  if(problems.length) throw new Error(problems.join('\n'));
  const sessions=sessionize(toTimeline(captures));
  if(!sessions.length) throw new Error('No listening sessions');
  if(command==='observer') console.log(JSON.stringify(evaluateObserver(sessions,plays,timeZone),null,2));
  else{
    if(!arg2) throw new Error('Expected candidate pool (full-library snapshot or external catalog)');
    const pool=loadPool(arg2);
    if(pool.problems.length) throw new Error(pool.problems.join('\n'));
    const nowMs=Date.now();
    const profile=buildHistoryProfile(plays,nowMs,timeZone);
    const session=sessions.at(-1)!;
    const prior=sessions.slice(0,-1);
    // Closed captures cannot establish that the last session is currently active.
    // The rank command treats it as a hypothetical continuation explicitly.
    console.log(JSON.stringify({hypotheticalContinuation:true,asOfMs:nowMs,
      ranked:rankCandidatesV2(pool,score(prior,{nowMs}),profile,{nowMs,session})},null,2));
  }
}else throw new Error('Unknown command');

}
