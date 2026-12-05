export const TRIAL_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Spotify listening trial</title><link rel="stylesheet" href="/trial/app.css"><script defer src="/trial/app.js"></script>
</head><body><main>
<header><p class="eyebrow">Spotify Curator</p><h1>Listening trial</h1><p>Two picks. Listen first, then tell us what fits and what you’d replay.</p></header>
<p id="status" role="status" aria-live="polite"></p>
<form id="login" hidden><label>Observer email<input name="email" type="email" autocomplete="username" maxlength="254" required></label>
<label>Observer password<input name="password" type="password" autocomplete="current-password" maxlength="1024" required></label>
<button>Sign in</button></form>
<section id="app" hidden>
<nav aria-label="Trial controls"><button id="start" type="button">Start a blind pair</button>
<button id="refresh" class="secondary" type="button">Refresh library &amp; start</button>
<button id="logout" class="quiet" type="button">Sign out</button></nav>
<p class="hint">The library snapshot is reused for up to an hour. Refresh after changing your Liked Songs.</p>
<div id="tracks"></div></section>
<noscript>Enable JavaScript to run the listening trial.</noscript>
</main></body></html>`;

export const TRIAL_CSS = `
:root{color-scheme:dark;font:16px/1.5 system-ui,sans-serif;background:#101411;color:#eef6ef;--muted:#aabdac;--line:#36453a;--green:#99efac}
*{box-sizing:border-box}body{margin:0}main{width:min(100%,48rem);margin:auto;padding:2rem max(1.15rem,4vw) 4rem}
header{margin-bottom:1.75rem}h1{font-size:clamp(2rem,7vw,3rem);line-height:1.08;margin:.15em 0}
p{margin:.5em 0}.eyebrow{color:var(--green);font-weight:750;letter-spacing:.13em;text-transform:uppercase;font-size:.78rem}
header p:last-child,.hint{color:var(--muted)}nav{display:flex;flex-wrap:wrap;gap:.55rem}
button,a,input,select{font:inherit}button,.spotify-link{min-height:44px;border-radius:.65rem;padding:.65rem .9rem;border:1px solid transparent;cursor:pointer;font-weight:700}
button{color:#122319;background:var(--green)}button.secondary{color:#edf6ed;background:#25342a;border-color:var(--line)}
button.quiet{color:var(--muted);background:transparent}button:disabled,select:disabled{opacity:.55;cursor:default}
input,select{display:block;width:100%;margin-top:.25rem;padding:.55rem .65rem;min-height:44px;border:1px solid var(--line);background:#101612;color:inherit;border-radius:.45rem}
label{display:block;font-weight:650}form{display:grid;gap:.75rem}#login{max-width:28rem;border:1px solid var(--line);border-radius:.85rem;padding:1rem}
[hidden]{display:none!important}.hint{font-size:.87rem;margin:.75rem 0 1.25rem}
#tracks{display:grid;gap:.8rem}article{min-width:0;background:#1a231d;border:1px solid var(--line);border-radius:.85rem;padding:1rem}
.track-heading{display:flex;align-items:flex-start;gap:.65rem}.label{display:grid;place-items:center;min-width:2rem;height:2rem;background:#2c4734;color:var(--green);border-radius:50%;font-weight:800}
h2{font-size:1.12rem;margin:0;overflow-wrap:anywhere}.artist{color:var(--muted);overflow-wrap:anywhere;margin:0}
.spotify-link{display:inline-flex;align-items:center;color:var(--green);border-color:var(--line);margin:.7rem 0;text-decoration:none}
#status{min-height:1.5rem;color:var(--muted);margin:0 0 .85rem}.error{color:#ffb6aa!important}
:focus-visible{outline:2px solid #bcffcf;outline-offset:3px}
@media(min-width:42rem){#tracks{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

export const TRIAL_JS = String.raw`
const byId=id=>document.getElementById(id);
const login=byId('login'), app=byId('app'), status=byId('status'), tracks=byId('tracks');
const start=byId('start'), refresh=byId('refresh'), logout=byId('logout');
const storageKey='spotify-trial-current';
const savedKey='spotify-trial-verdicts';
const readyKey='spotify-trial-ready';
let busy=false, resumeId=sessionStorage.getItem(storageKey);
const getSaved=()=>{try{return JSON.parse(sessionStorage.getItem(savedKey)||'{}')}catch{return {}}};
function message(text,error=false){status.textContent=text;status.classList.toggle('error',error)}
function screen(signedIn){login.hidden=signedIn;app.hidden=!signedIn}
function controls(){
  start.disabled=refresh.disabled=logout.disabled=busy;
  start.textContent=resumeId?'Resume trial':'Start a blind pair';
}
async function request(path,data){
  const init=data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)};
  const response=await fetch('/trial/'+path,init);
  const result=await response.json();
  if(!response.ok){
    if(response.status===401&&path!=='login')screen(false);
    const error=new Error(result.error||'Try again.');error.status=response.status;throw error;
  }
  return result;
}
function add(parent,tag,text,kind){
  const element=document.createElement(tag);if(text!==undefined)element.textContent=text;
  if(kind)element.className=kind;parent.append(element);return element;
}
function selectVerdict(form,title,name){
  const label=add(form,'label',title);
  const select=add(label,'select');select.name=name;select.required=true;
  const empty=add(select,'option','Choose…');empty.value='';
  for(const [value,text] of [['yes','Yes'],['somewhat','Somewhat'],['no','No'],['unsure','Unsure']]){
    add(select,'option',text).value=value;
  }
  return select;
}
function showTrial(trial){
  tracks.replaceChildren();
  trial.recommendations.forEach((item,index)=>{
    const card=add(tracks,'article');const heading=add(card,'div',undefined,'track-heading');
    add(heading,'span',String.fromCharCode(65+index),'label');
    const copy=add(heading,'div');add(copy,'h2',item.name);add(copy,'p',item.artists.join(', '),'artist');
    const id=/^spotify:track:([A-Za-z0-9]+)$/.exec(item.uri)?.[1];
    if(id){const link=add(card,'a','Open in Spotify','spotify-link');
      link.href='https://open.spotify.com/track/'+id;link.target='_blank';link.rel='noopener noreferrer'}
    const form=add(card,'form');const fit=selectVerdict(form,'Fits right now?','fit');
    const replay=selectVerdict(form,'Would you replay it?','replay');
    const save=add(form,'button','Save verdict');
    const existing=getSaved()[item.recommendationId];
    if(existing){fit.value=existing.fit;replay.value=existing.replay;fit.disabled=replay.disabled=save.disabled=true;save.textContent='Saved'}
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if(save.disabled)return;
      save.disabled=true;
      const verdict={fit:fit.value,replay:replay.value};
      try{
        await request('feedback',{trialId:trial.trialId,recommendationId:item.recommendationId,...verdict});
        const list=getSaved();list[item.recommendationId]=verdict;
        sessionStorage.setItem(savedKey,JSON.stringify(Object.fromEntries(Object.entries(list).slice(-40))));
        fit.disabled=replay.disabled=true;save.textContent='Saved';message('Verdict saved.');
      }catch(error){save.disabled=false;message(error.message,true)}
    });
  });
}
function showReady(data){
  sessionStorage.setItem(readyKey,data.trialId);
  showTrial(data);
  message(data.libraryRows+' Liked Songs checked'+(data.librarySource==='cache'?' · reused snapshot':data.librarySource==='spotify'?' · fetched from Spotify':'')+'.');
}
async function restore(){
  const id=sessionStorage.getItem(readyKey);
  if(!id||resumeId)return;
  busy=true;controls();
  try{
    const data=await request('start',{continuationId:id});
    if(data.status==='ready')showReady(data);
  }catch(error){message(error.message,true)}
  finally{busy=false;controls()}
}
async function run(force){
  if(busy)return;
  busy=true;controls();
  let continuationId=force?null:resumeId;
  message(force?'Refreshing your Liked Songs…':'Loading a blind pair…');
  try{
    for(let i=0;i<60;i++){
      const data=await request('start',continuationId?{continuationId}:force?{refreshLibrary:true}:{});
      if(data.status==='ready'){
        resumeId=null;sessionStorage.removeItem(storageKey);showReady(data);
        return;
      }
      if(data.status!=='continue'||!data.continuationId)throw new Error('Unexpected trial response.');
      continuationId=data.continuationId;resumeId=continuationId;sessionStorage.setItem(storageKey,continuationId);
      message('Checking '+data.scanned+' of '+(data.total??'…')+' Liked Songs…');
      await new Promise(resolve=>setTimeout(resolve,300));
    }
    message('Scan paused. Tap Resume trial to continue.');
  }catch(error){
    if(/^(Scan expired|Cached library was incomplete|Liked Songs changed|Incomplete library scan|Preference inputs changed)/.test(error.message)){
      resumeId=null;sessionStorage.removeItem(storageKey);
    }
    message(error.message,true);
  }finally{busy=false;controls()}
}
login.addEventListener('submit',async event=>{
  event.preventDefault();const button=login.querySelector('button');const form=new FormData(login);
  button.disabled=true;
  try{await request('login',Object.fromEntries(form));login.reset();screen(true);message('');controls();await restore()}
  catch(error){login.elements.password.value='';message(error.message,true)}
  finally{button.disabled=false}
});
start.addEventListener('click',()=>run(false));
refresh.addEventListener('click',()=>run(true));
logout.addEventListener('click',async ()=>{
  logout.disabled=true;
  try{await request('logout',{});tracks.replaceChildren();resumeId=null;sessionStorage.removeItem(storageKey);
    sessionStorage.removeItem(savedKey);sessionStorage.removeItem(readyKey);screen(false);message('Signed out.')}
  catch(error){message(error.message,true)}
  finally{controls()}
});
request('session').then(result=>{screen(result.signedIn);controls();if(result.signedIn)return restore()}).catch(error=>message(error.message,true));
`;
