// Time the real event path independently of a reviewer or a coding model.
// As in verify-alerts, simulate already-running desktop owners in the harness.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { until } from '../../e2e/lib/wait.mjs';

const { OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token,
  OMP_PULSE_TEST_SESSIONS: root, PI_CODING_AGENT_DIR: profile, OMP_PULSE_TEST_STATE_DIR: state } = process.env;
assert(token && tmp && root === join(tmp,'data','omp','sessions') && profile === join(tmp,'agent') &&
  state === join(tmp,'state') && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'));
const repo = join(tmp,'fixture'), cwd = join(tmp,'linked'), dir = join(root,'--linked--');
mkdirSync(repo);
mkdirSync(dir);
const git = (...args) => execFileSync('git', ['-C', repo, ...args], {stdio: 'ignore'});
git('init');
git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','Linked owners');
git('worktree','add','--detach',cwd,'HEAD');
const link = JSON.parse(readFileSync(join(state,'link.json')));
const workers = [];
const check = 'make test';
const lastActivity = Date.now() - 292000;

async function connect(title, time) {
  const id = crypto.randomUUID(), path = join(dir,`2026-10-15T01-00-00-000Z_${id}.jsonl`);
  const worker = {path, owner: spawn('sleep',['60'],{stdio:'ignore'})};
  workers.push(worker);
  writeFileSync(path, JSON.stringify({type:'session',version:3,id,cwd,title,timestamp:new Date(time-1).toISOString()})+'\n');
  let parentId = id;
  worker.add = (at, message) => {
    const entry = {type:'message',id:crypto.randomUUID(),parentId,timestamp:new Date(at).toISOString(),message:{...message,timestamp:at}};
    appendFileSync(path, JSON.stringify(entry)+'\n');
    parentId = entry.id;
  };
  worker.add(time, {role:'user',content:'Fix the regression and run make test.'});
  const ws = new WebSocket(`ws://127.0.0.1:${link.port}/link`, {headers:{Authorization:`Bearer ${link.token}`}});
  worker.socket = ws;
  await once(ws,'open');
  worker.send = frame => ws.send(JSON.stringify(frame));
  worker.send({type:'hello',protocol:3,pid:worker.owner.pid,sessionPath:path,isStreaming:true});
}

async function api(path, body) {
  const response = await fetch(base+'/api/'+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result = await response.json();
  assert(response.ok && result.ok !== false, result.error);
  return result;
}

function finish(worker, command) {
  const t = Date.now();
  worker.add(t-2,{role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'test',name:'bash',arguments:{command}}]});
  worker.add(t-1,{role:'toolResult',toolCallId:'test',toolName:'bash',isError:false,content:[{type:'text',text:'ok'}]});
  const message = {role:'assistant',stopReason:'stop',content:[{type:'text',text:'Done.'}]};
  worker.add(t,message);
  worker.send({type:'message_end',message});
  worker.send({type:'agent_end',messages:[],isTerminal:true});
  return t;
}

try {
  await connect('Fixed', Date.now()-2000);
  await connect('Wrong check', Date.now()-2000);
  await connect('No reply', lastActivity);
  const paths = workers.map(w=>w.path);
  await until('linked and running',async()=>{
    const sessions = (await api('sessions')).sessions;
    return paths.every(path=>sessions.some(s=>s.path===path && s.running));
  });
  const start = Date.now();
  const {job} = await api('director/jobs',{action:'create',title:'Watch desktop owners',task:'No redirection.',schedule:{every:30},
    watch:{kind:'chats',of:paths},policy:{mode:'supervise',events:true,project:cwd,budget:500,deadline:start+120000,
      limit:1,moves:['verify'],push:paths.map(path=>({path,check}))}});
  const read = async () => (await api('director/jobs')).jobs.find(j=>j.id===job.id);
  await until('watching all three owners',async()=>(await read()).shift.board.every(b=>b.state==='working'));
  const first = Date.now()-start;
  const doneAt = finish(workers[0],check);
  await until('passed check',async()=>(await read()).shift.board[0].state==='passed');
  const finishMs = Date.now()-doneAt;
  const driftAt = finish(workers[1],'make lint');
  await until('drift',async()=>(await read()).shift.board[1].state==='drift');
  const driftMs = Date.now()-driftAt;
  const result = await until('silence without another event',async()=>{
    const j = await read();
    return j.state==='paused' && j;
  },{timeout:20000,every:50});
  const silenceMs = Date.now()-lastActivity;
  const states = result.shift.board.map(b=>b.state);
  const actions = result.shift.actions.length;
  console.log(JSON.stringify({first,finishMs,driftMs,silenceMs,afterThresholdMs:silenceMs-300000,states,actions,runs:result.runs}));
  assert.deepEqual(states,['passed','drift','stalled']);
  assert(silenceMs>=300000 && actions===0 && result.runs===0);
} finally {
  for(const w of workers) { w.socket?.close(); w.owner.kill(); }
}
