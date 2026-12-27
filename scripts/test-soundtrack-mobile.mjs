// Browser-level test of the exact static assets packaged in Observer, with synthetic data only.
// Uses GitHub's installed Chromium/Chrome and Node's built-in WebSocket (no extra test dependency).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { verifyMotion } from './soundtrack-motion-checks.mjs';
import { buildSamplePreviewStory } from '../wrapped/src/sample-preview.ts';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'soundtrack-visual-'));
const assets = path.join(tmp, 'assets');
const build = spawnSync(process.execPath, ['scripts/build-wrapped-android.mjs', assets], { stdio:'inherit' });
assert.equal(build.status, 0);
const sample = buildSamplePreviewStory();
assert.equal(sample.integrity.datasetMode, 'sample_preview');
sample.personalNotes = [{ title:'A sample note', text:'Synthetic example for visual testing. This is not a personal listening record.', evidence:'A generated fixture for the renderer.' }];
let report = JSON.stringify(sample);
function changeSample(mode) {
  const fixture = structuredClone(sample);
  fixture.personalNotes = [];
  fixture.clock.peakMusicHour = fixture.clock.peakPodcastHour = 0;
  fixture.integrity.totalMusicPlays = Number(mode === 'music');
  fixture.integrity.totalPodcastPlays = Number(mode === 'podcast');
  for (const bin of fixture.clock.hourlyBins) {
    bin.musicHours = bin.musicPlays = Number(mode === 'music' && bin.hour === 0);
    bin.podcastHours = bin.podcastPlays = Number(mode === 'podcast' && bin.hour === 0);
  }
  report = JSON.stringify(fixture);
}
const contentTypes = { '/index.html':'text/html', '/app.js':'application/javascript', '/styles.css':'text/css', '/figtree.ttf':'font/ttf' };
const server = createServer(async (req, res) => {
  const route = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (route === '/api/wrapped/story') { res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'});res.end(report);return; }
  const file = contentTypes[route] ? route : null;
  if (!file) { res.writeHead(404);res.end();return; }
  try { res.writeHead(200, {'Content-Type':contentTypes[file]});res.end(await readFile(path.join(assets,'wrapped',file.slice(1)))); }
  catch { res.end(); }
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const origin = 'http://127.0.0.1:'+server.address().port;
const chromePath = process.env.CHROME_PATH || ['google-chrome','chromium','chromium-browser'].find(bin => spawnSync(bin,['--version'],{stdio:'ignore'}).status===0);
assert(chromePath, 'Chrome is needed to verify mobile visuals.');
const chrome = spawn(chromePath, ['--headless=new','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-port=0','--user-data-dir='+path.join(tmp,'profile'),'about:blank'], {stdio:'ignore'});
const sleep = ms => new Promise(r=>setTimeout(r,ms));
let ws, id=0;
const pending = new Map();
const errors=[], external=[];
const until = async (fn, message) => {for(let i=0;i<100;i++){const v=await fn().catch(()=>false);if(v)return v;await sleep(100)}throw Error(message)};
try {
  const port=await until(async()=>Number((await readFile(path.join(tmp,'profile','DevToolsActivePort'),'utf8')).split('\n')[0]),'Chrome debug port not ready');
  const page=await until(async()=> (await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page'),'Chrome page not ready');
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true})});
  ws.addEventListener('message', ev => {
    const m=JSON.parse(ev.data);
    if(m.id){const task=pending.get(m.id);if(task){pending.delete(m.id);m.error?task.reject(Error(m.error.message)):task.resolve(m.result)}}
    else if(m.method==='Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text+':'+(m.params.exceptionDetails.exception?.description??''));
    else if(m.method==='Network.requestWillBeSent'){const url=m.params.request.url;if(url.startsWith('http')&&!url.startsWith(origin+'/'))external.push(new URL(url).origin)}
  });
  const call=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;pending.set(n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));});
  const evalJS=async(expression)=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
  const click=async(selector)=>{const clicked=await evalJS(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return false;if(typeof e.click==="function")e.click();else e.dispatchEvent(new MouseEvent("click",{bubbles:true}));return true})()`);assert(clicked,'Missing control: '+selector);await sleep(120);}
  await call('Runtime.enable');await call('Page.enable');await call('Network.enable');
  await call('Emulation.setDeviceMetricsOverride',{width:393,height:873,deviceScaleFactor:1,mobile:true,screenWidth:393,screenHeight:873});
  await call('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
  await call('Page.navigate',{url:origin+'/index.html?observer=1'});
  await until(()=>evalJS("!!document.querySelector('.st-layout')"),'Story did not load.');
  const scenes=await evalJS("Array.from(document.querySelectorAll('#chapter-progress button')).map(b=>b.getAttribute('aria-label'))");
  assert(scenes.length===11,'Missing chapters: '+JSON.stringify(scenes));
  const snapshots=[];
  for(let i=0;i<scenes.length;i++){
    await click(`#chapter-progress [data-go="${i}"]`);
    await sleep(380);
    if(i===1) { const first=await evalJS("document.querySelector('[data-month]')?.getAttribute('data-month')"); assert(first);await click('[data-month]'); }
    if(i===2) {await click('[data-artist]');}
    if(i===3) { const before=await evalJS("document.querySelector('.st-clock-time').textContent");await click('[data-hour="12"]');const after=await evalJS("document.querySelector('.st-clock-time').textContent");assert(after.includes('12'), 'Clock detail did not change: '+before+' -> '+after);}
    if(i===4) {await click('[data-answer="0"]');assert(await evalJS("document.querySelector('#quiz-result').textContent.length>20"));}
    if(i===5) {await click('[data-capsule="0"]');assert(await evalJS("document.querySelector('#capsule-result').textContent.includes('minutes of music')"));}
    if(i===6) {await click('[data-comeback="1"]');}
    if(i===8) {await click('[data-surprise="next"]');}
    const layout=await evalJS("({width:document.documentElement.scrollWidth,viewport:innerWidth,main:document.querySelector('.st-main').scrollWidth,mainWidth:document.querySelector('.st-main').clientWidth,broken:document.querySelector('#chapter').innerText.includes('NaN'),hover:/hover (any|for|over)/i.test(document.querySelector('#chapter').innerText),title:document.querySelector('#chapter').innerText.slice(0,100)})");
    assert(layout.width<=layout.viewport+1 && layout.main<=layout.mainWidth+1&&!layout.broken&&!layout.hover,JSON.stringify({scene:scenes[i],layout}));
    const next=await evalJS("(()=>{const r=document.querySelector('#st-next').getBoundingClientRect();return r.height>=44&&r.bottom<=innerHeight+1})()");
    assert(next,'Navigation out of viewport');
    // Capture the page after the interaction with full chapter at its current scroll position.
    const shot=await call('Page.captureScreenshot',{format:'jpeg',quality:70,captureBeyondViewport:false});
    snapshots.push([i,shot.data]);
    if(await evalJS("document.querySelector('.st-main').scrollHeight>document.querySelector('.st-main').clientHeight+30")) {
      await evalJS("document.querySelector('.st-main').scrollTop=document.querySelector('.st-main').scrollHeight");
      await sleep(160);
      const bottom=await call('Page.captureScreenshot',{format:'jpeg',quality:65,captureBeyondViewport:false});
      snapshots.push([i+100,bottom.data]);
      await evalJS("document.querySelector('.st-main').scrollTop=0");
    }
    await writeFile(path.join(tmp,`scene-${i}.jpg`),Buffer.from(shot.data,'base64'));
    console.log('Verified scene '+(i+1)+': '+scenes[i]);
  }
  // Explicitly test a chapter swipe via coordinate touch events and keyboard alternative.
  await click('#chapter-progress [data-go="0"]');
  const y=315;
  await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:350,y}]});
  await call('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:120,y}]});
  await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await sleep(400);
  assert(await evalJS("document.querySelector('#chapter-progress [aria-current=step]').dataset.go==='1'"),'Swipe did not advance');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await sleep(400);
  assert(await evalJS("document.querySelector('#chapter-progress [aria-current=step]').dataset.go==='2'"),'Keyboard navigation failed');
  await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert(await evalJS("parseFloat(getComputedStyle(document.querySelector('.st-chapter')).animationDuration)<0.01"),'Reduced motion not applied');
  for(const screen of [{width:360,height:740},{width:430,height:932}]){
    await call('Emulation.setDeviceMetricsOverride',{...screen,deviceScaleFactor:1,mobile:true});
    await click('#chapter-progress [data-go="2"]');
    assert(await evalJS("document.querySelector('.st-main').scrollWidth<=document.querySelector('.st-main').clientWidth+1"),'Chart overflows at narrow width');
  }
  // A lower-row capsule can hide its reveal below the fixed footer on shorter phones.
  // Exercise real coordinate touch, not merely a programmatic click or DOM presence.
  await call('Emulation.setDeviceMetricsOverride',{width:360,height:740,deviceScaleFactor:1,mobile:true,screenWidth:360,screenHeight:740});
  await click('#chapter-progress [data-go="5"]');
  const tile = await evalJS(`(()=>{const e=document.querySelector('[data-capsule="3"]');e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[tile]});
  await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await until(()=>evalJS(`(()=>{const pane=document.querySelector('.st-main').getBoundingClientRect();const r=document.querySelector('#capsule-result .st-result')?.getBoundingClientRect();return document.querySelector('[data-capsule="3"]').getAttribute('aria-pressed')==='true'&&r&&r.top>=pane.top-1&&r.top+Math.min(r.height,180)<=pane.bottom+1})()`),'Tapped time capsule reveal is not visible.');
  const narrowCapsule=await call('Page.captureScreenshot',{format:'jpeg',quality:70,captureBeyondViewport:false});
  snapshots.push([205,narrowCapsule.data]);
  console.log('Verified actual touch on lower-row capsule with visible reveal at 360x740, reduced motion.');
  await verifyMotion({ call, evalJS, until, sleep, changeSample });
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  // Synthetic screenshots only: encode in short log segments for reviewer inspection.
  for(const [scene,b64] of snapshots){for(let j=0;j<b64.length;j+=6000)console.log(`SOUNDTRACK_SCREEN ${scene} ${j/6000} ${b64.slice(j,j+6000)}`);}
  console.log('Visual smoke passed: '+scenes.length+' chapters; synthetic data, no external fetches, mobile touch and keyboard navigation.');
} finally {
  ws?.close();
  const closed = chrome.exitCode !== null || chrome.signalCode !== null ? Promise.resolve() : new Promise(resolve => chrome.once('close', resolve));
  chrome.kill();
  await Promise.race([closed, sleep(2000)]);
  await new Promise(resolve=>server.close(resolve));
  await rm(tmp,{recursive:true,force:true,maxRetries:8,retryDelay:250});
}
