/** Local-only blinded comparison: no network or production deployment. */
import { readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { resolve, dirname, basename, sep } from 'node:path';
import { readCaptures,toTimeline } from './capture.ts';
import { sessionize } from './sessionize.ts';
import { loadPool } from './candidates.ts';
import { indexCompactProfile } from '../../../src/recommendation/compact-profile.ts';
import { createLabTrial,publicLabTrial,rankLab,summarizeLab,recordLabVote,type LabTrial,type LabVote,type Verdict } from './recommendation-lab.ts';

const [command,...args]=process.argv.slice(2);
const readJson=(path:string):unknown=>JSON.parse(readFileSync(path,'utf8'));
const writePrivate=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});
const expose=(data:unknown)=>console.log(JSON.stringify(data,null,2));

function outsideRepo(path:string) {
  const full=resolve(path);
  const repo=realpathSync(resolve(import.meta.dirname,'../../..'));
  const actual=existsSync(full)?realpathSync(full):resolve(realpathSync(dirname(full)),basename(full));
  if(actual===repo||actual.startsWith(repo+sep))throw Error('Private trial files must be outside the repository');
  return actual;
}

if(command==='start'){
  const [profilePath,captureDir,poolPath,statePath,count]=args;
  if(!profilePath||!captureDir||!poolPath||!statePath)throw Error('start PROFILE CAPTURES POOL PRIVATE_STATE [PAIRS]');
  const state=outsideRepo(statePath);
  const cutoff=Date.now();
  const history=indexCompactProfile(readJson(profilePath),cutoff);
  const {captures,problems}=readCaptures(captureDir);
  if(problems.length||captures.some(c=>!c.end))throw Error('Invalid or unclosed observer capture');
  const pool=loadPool(poolPath);
  if(pool.problems.length)throw Error('Invalid candidate pool');
  const sessions=sessionize(toTimeline(captures));
  if(!sessions.length)throw Error('No observed listening sessions');
  const trial=createLabTrial(rankLab(pool.tracks,history,sessions,cutoff),cutoff,count===undefined?3:Number(count));
  writePrivate(state,trial);
  expose(publicLabTrial(trial));
}else if(command==='show'||command==='vote'||command==='summary'){
  const [statePath,pairId,verdict]=args;
  if(!statePath)throw Error('Expected private state path');
  const state=outsideRepo(statePath),trial=readJson(state) as LabTrial;
  if(trial.version!==1||!Array.isArray(trial.pairs)||!/^[-a-f0-9]{36}$/.test(trial.id)||trial.pairs.some((p,i)=>p.id!==trial.id+'-'+(i+1)))throw Error('Invalid trial');
  const fileFor=(id:string)=>resolve(dirname(state),trial.id+'.'+id+'.vote.json');
  const votes:LabVote[]=trial.pairs.flatMap(p=>existsSync(fileFor(p.id))?[readJson(fileFor(p.id)) as LabVote]:[]);
  if(command==='vote'){
    if(!pairId||!verdict)throw Error('vote PRIVATE_STATE PAIR_ID A|B|tie|neither');
    const changed=recordLabVote(trial,votes,pairId,verdict as Verdict);
    if(changed.length>votes.length)writePrivate(fileFor(pairId),changed.at(-1));
    expose({status:'recorded',pairId,verdict});
  }else if(command==='show')expose(publicLabTrial(trial));
  else expose(summarizeLab(trial,votes));
}else throw Error('Expected start, show, vote or summary');
