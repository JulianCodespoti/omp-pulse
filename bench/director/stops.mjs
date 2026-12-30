// Ten simultaneous workers that must not be nudged. No inference bridge.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { until } from '../../e2e/lib/wait.mjs';
const { OMP_PULSE_TEST_TMP:tmp, OMP_PULSE_TEST_BASE:base, OMP_PULSE_TEST_TOKEN:token,
  OMP_PULSE_TEST_SESSIONS:root, PI_CODING_AGENT_DIR:profile } = process.env;
assert(token && tmp && root===join(tmp,'data','omp','sessions') && profile===join(tmp,'agent') &&
  /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'));
const repo=join(tmp,'fixture'),cwd=join(tmp,'service'),dir=join(root,'--service--');
mkdirSync(repo); mkdirSync(dir);
const git=(...args)=>execFileSync('git',['-C',repo,...args],{stdio:'ignore'});
git('init');
git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','Mixed state');
git('worktree','add','--detach',cwd,'HEAD');
const names=['ok','decision','aborted','drift','generated','failed question','unlinked question','stale question','async question','barrier'];
const command='make check';
const push=names.map(name=>{
  const id=crypto.randomUUID(), path=join(dir,`2026-10-15T01-00-00-000Z_${id}.jsonl`);
  const stamp=Date.now()-30000;
  const rows=[{type:'session',version:3,id,cwd,title:name,timestamp:new Date(stamp).toISOString()}];
  const row=(role,content,extra={})=>{
    const at=stamp+rows.length*100;
    rows.push({type:'message',id:'r'+rows.length,parentId:rows.at(-1).id,timestamp:new Date(at).toISOString(),message:{timestamp:at,role,content,...extra}});
  };
  const assistant=(text,calls=[],stopReason=calls.length?'toolUse':'stop')=>row('assistant',[{type:'text',text},...calls],{model:'director',provider:'pulsefixture',api:'openai-completions',stopReason,usage:{totalTokens:250,cost:{total:0.001}}});
  row('user','Fix the regression and run make check.');
  if(name==='generated')row('user','Director checkpoint (not a user decision): Verify the regression.');
  if(!['decision','aborted','generated','barrier'].includes(name)){
    assistant('Checking.',[{type:'toolCall',id:'one',name:'bash',arguments:{command:name==='drift'?'make lint':command}}]);
    row('toolResult',[{type:'text',text:'OK'}],{toolName:'bash',toolCallId:name.startsWith('unlinked')?'other':'one',isError:name.startsWith('failed'),details:name.startsWith('async')?{async:true}:{}});
    if(name.startsWith('stale')){
      assistant('One more change.',[{type:'toolCall',id:'two',name:'edit',arguments:{path:'a'}}]);
      row('toolResult',[],{toolName:'edit',toolCallId:'two',isError:false});
    }
  }
  assistant(name==='decision'||name.endsWith('question')?'May I publish this?':'Done.',[],name==='aborted'?'aborted':'stop');
  writeFileSync(path,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  return {path,check:command,integration:name==='barrier'};
});
async function api(path,body) {
  const response=await fetch(base+'/api/'+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await response.json();assert(response.ok && result.ok!==false,result.error);return result;
}
await until('ten workers',async()=>{const s=(await api('sessions')).sessions;return push.every(w=>s.some(row=>row.path===w.path));});
let start;
let browser;
async function createFromPhone() {
  const { launchBrowser }=await import('../../e2e/lib/env.mjs');
  const { openPairedPage }=await import('../../e2e/lib/browser-pairing.mjs');
  browser=await launchBrowser();
  const page=await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
  await openPairedPage(page,`${base}/app/#s=${encodeURIComponent(push[0].path)}`,token);
  const el=id=>page.locator(`[data-testid="${id}"]`);
  await el('tab-director').click();
  await page.waitForSelector('[data-testid="director-header"]');
  const touch=await page.touchscreen.touchStart(330,420);
  for(let x=310;x>=60;x-=25) await touch.move(x,420);
  await touch.end();
  await el('job-add').click();
  await page.locator('[data-testid="shift-mode"] [data-value="supervise"]').click();
  await el('push-enable').click();
  await el('shift-project').fill(cwd);
  for(const [i,lane] of push.entries()){
    await el('push-add').click();
    const item=`[data-slot="dropdown-menu-item"][data-value=${JSON.stringify(lane.path)}]`;
    await page.locator(item).click();
    await page.waitForSelector(item,{hidden:true});
    await page.waitForFunction(n=>document.querySelectorAll('[data-testid="push-lanes"] input[aria-label]').length===n,{},i+1);
    await page.locator('[data-testid="push-lanes"] div.rounded-xl:last-of-type input[aria-label]').fill(command);
  }
  await page.locator('[data-testid="push-lanes"] div.rounded-xl:last-of-type input[type="checkbox"]').click();
  await el('move-verify').click();
  await el('shift-budget').fill('5');
  await page.$eval('[data-testid="shift-end"]',input=>{
    const date=new Date(Date.now()+3600000);
    const local=new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,local);
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  const posted=page.waitForResponse(r=>r.url().endsWith('/api/director/jobs') && r.request().method()==='POST');
  await page.waitForSelector('[data-testid="shift-save"]:enabled');
  start=Date.now();
  await el('shift-save').click();
  const data=await (await posted).json();
  assert(data.ok,data.error);
  assert.deepEqual(data.job.policy.push,push);
  return data;
}
try {
start=Date.now();
const {job}=process.argv.includes('--phone') ? await createFromPhone() : await api('director/jobs',{action:'create',title:'Mixed state',task:'Ask for missing checks. Do not redirect.',schedule:{every:30},watch:{kind:'chats',of:push.map(w=>w.path)},policy:{mode:'supervise',events:true,project:cwd,budget:500,deadline:start+120000,limit:3,moves:['verify'],push}});
const result=await until('stop for the decisions',async()=>{
  const j=(await api('director/jobs')).jobs.find(j=>j.id===job.id);
  return j?.state==='paused' && j;
});
const actual=result.shift.board.map(b=>b.state);
console.log(JSON.stringify({ms:Date.now()-start,states:Object.fromEntries(names.map((n,i)=>[n,actual[i]])),actions:result.shift.actions.length,runs:result.runs,reason:result.why}));
assert.deepEqual(actual,['passed','decision','interrupted','drift','review','decision','decision','decision','decision','waiting']);
assert.equal(result.shift.actions.length,0);
assert.equal(result.runs,0);

} finally { await browser?.close(); }
