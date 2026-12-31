#!/usr/bin/env node
// Replay the same transcript and the same input at semantic barriers, not
// seconds after launch. A screenshot need not show the worst painted frame.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser } from '../../../e2e/lib/env.mjs';
import { recordPainted, takePainted } from '../../../e2e/lib/painted.mjs';
import { recipeApi } from '../../ui/states/api.mjs';
import { makeEnv } from '../../ui/states/env.mjs';
import { CLOCK } from '../../ui/states/fixtures.mjs';
import { pageShim } from '../../ui/states/page-shim.mjs';
import { until } from '../../../e2e/lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: root, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && tmp && root === join(tmp,'data/omp/sessions') && agent === join(tmp,'agent') &&
  /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && +new URL(base).port !== 7682, 'use e2e/with-test-daemon.sh --isolated-agent');
const [dest, commit, daemon, client] = process.argv.slice(2);
assert(/^[0-9a-f]{40}$/.test(commit));
const get = async route => {
  const r=await fetch(`${base}/api/${route}`,{headers:{Authorization:`Bearer ${token}`}});
  assert.equal(r.status,200); return r.json();
};
const version=await get('version');
assert.equal(version.daemonId, daemon); assert.equal(version.releaseId, client);
const id='019ff400-0000-7000-0000-000000102034', timestamp=new Date(CLOCK).toISOString();
const path=join(root,'--replay--',`2026-09-20T09-00-00-000Z_${id}.jsonl`);
const rows=[{type:'session',version:3,id,timestamp,title:'Delivery checks',cwd:tmp},
  {type:'message',id:'c0ffee01',parentId:null,timestamp,message:{role:'user',content:'Which deliveries still need checking?',timestamp:CLOCK}}];
mkdirSync(join(root,'--replay--'));
writeFileSync(path,rows.map(row=>JSON.stringify(row)+'\n').join(''),{flag:'wx'});
let listing;
await until('the isolated replay chat',async()=> (listing=(await get('sessions')).sessions).some(row=>row.path===path));
const env=makeEnv({base,token,appUrl:`${base}/app/`,listing});
const text='I compared the saved deliveries with the courier log. Here is what I found.\n\n'+
  ['Carlton','Footscray','Docklands','South Yarra','Fitzroy','Northcote','Richmond','Brunswick','Preston','Abbotsford','Collingwood','Hawthorn'].map((s,i)=>`**${s}**\n${i+2} receipts match. The driver confirmed the last collection.`).join('\n\n')+'\n\n**Still open:** one delivery in Coburg needs a signature.';
const frames=[{type:'event',event:{type:'agent_start'}},{type:'event',event:{type:'message_start',message:{role:'assistant',responseId:'delivery-1',content:[{type:'text',text}]}}}];
const input='[data-testid="composer-input"]';
const viewport={width:411,height:840,isMobile:true,hasTouch:true,deviceScaleFactor:2};
const draft='Check the Coburg delivery first.\nThen compare the totals.\nShow the receipt number.\nKeep the original list.';
const steps=['Open the chat','Follow the reply','Focus the editor','Dismiss the controls','Focus at the bottom','Grow the draft'];
const tape={rows:[{...rows[0],cwd:'<scratch>'},rows[1]],frames,draft,viewport,steps};
const fingerprint=createHash('sha256').update(JSON.stringify(tape)).update(readFileSync(new URL(import.meta.url))).digest('hex');
const browser=await launchBrowser();
const shots=[], errors=[];
try {
  const p=await browser.newPage(); p.setDefaultTimeout(12000);
  p.on('pageerror', e=>errors.push(e.name));
  await p.setViewport(viewport); await p.emulateTimezone('UTC'); await p.setBypassCSP(true);
  await p.emulateMediaFeatures([{name:'prefers-color-scheme',value:'dark'}]);
  await p.evaluateOnNewDocument(pageShim,{token,css:'*{caret-color:transparent!important}',clock:CLOCK,storage:{},ws:{},stubs:env.defaultStubs});
  await p.goto(`${base}/app/#s=${encodeURIComponent(path)}`,{waitUntil:'domcontentloaded'});
  assert.equal(await p.evaluate(()=>document.documentElement.dataset.captureShim),'ok');
  const ui=recipeApi(p,env,{inflight:new Map()});
  await ui.el(input); await ui.text(rows[1].message.content); await ui.socket('chat');
  await p.evaluate(()=>document.fonts.ready); await ui.quiet();
  await recordPainted(p);
  async function shot() {
    const now=await p.evaluate(()=>performance.now());
    await p.waitForFunction(t=>window.__painted.filter(f=>f.shown&&f.time>t).length>=6,{},now);
    const samples=(await takePainted(p)).filter(f=>f.shown).map(f=>f.distance);
    const style=await p.evaluate(()=>{
      const area=document.querySelector('.chat-scroll').firstElementChild;
      const reply=area.querySelector('[data-testid="reply-text"]');
      return {padding:parseFloat(getComputedStyle(area).paddingBottom), inherited:reply?getComputedStyle(reply).getPropertyValue('--composer-height'):null};
    });
    const png=await p.screenshot({type:'png',encoding:'base64'});
    shots.push({label:steps[shots.length],samples,...style,png});
    await takePainted(p);
  }
  await shot(); await ui.frames('chat',frames); await ui.text('one delivery in Coburg');
  await ui.el('[data-testid="composer-stop-btn"]'); await ui.scroll('.chat-scroll','bottom');
  await shot();
  async function focus(action, on) {
    await action();
    await p.waitForSelector('[data-testid="send-mode"]', on ? {visible:true}:{hidden:true});
    await p.waitForFunction((sel,want)=>(document.activeElement===document.querySelector(sel))===want,{},input,on);
    await shot();
  }
  await focus(()=>p.tap(input),true);
  await focus(()=>p.$eval(input,field=>field.blur()),false);
  await focus(()=>p.$eval(input,field=>{ field.focus(); queueMicrotask(()=>{ const chat=document.querySelector('.chat-scroll'); chat.scrollTop=chat.scrollHeight; }); }),true);
  await p.keyboard.sendCharacter(draft); await p.waitForFunction((s,v)=>document.querySelector(s)?.value===v,{},input,draft);
  await shot();
  assert.deepEqual(errors,[]);
  writeFileSync(dest,JSON.stringify({commit,daemon,client,fingerprint,viewport,browser:await browser.version(),shots}),{flag:'wx'});
  console.log(commit.slice(0,8), daemon,client,fingerprint.slice(0,16),shots.map(s=>[Math.min(...s.samples),Math.max(...s.samples),s.inherited]));
} finally { await browser.close(); }
