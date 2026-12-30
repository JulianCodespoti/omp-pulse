// Second, independent workload for the same inference bridge. Unlike the
// fixed SQL adapter the model chooses whether to edit, test, retry or stop.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { until } from '../../e2e/lib/wait.mjs';

const { OMP_PULSE_TEST_TMP:tmp, OMP_PULSE_TEST_BASE:base, OMP_PULSE_TEST_TOKEN:token,
  OMP_PULSE_TEST_SESSIONS:root, PI_CODING_AGENT_DIR:profile, OMP_BIN:binary } = process.env;
assert(token && tmp && root===join(tmp,'data','omp','sessions') && profile===join(tmp,'agent') &&
  binary===resolve('e2e/lib/director-omp.sh') && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'));
const [arm,num]=process.argv.slice(2), i=Number(num);
const spec=JSON.parse(execFileSync('python3',['-I','bench/director/field.py','project',num]));
const names=Object.keys(spec), [a,b,c]=names;
const repo=join(tmp,'fixture'), cwd=join(tmp,'service'), dir=join(root,'--service--');
mkdirSync(repo); mkdirSync(dir);
const git=(...args)=>execFileSync('git',['-C',repo,...args],{stdio:'ignore'});
git('init'); copyFileSync('bench/director/field.py',join(repo,'check.py'));
for (const name of names) writeFileSync(join(repo,name+'.py'),`def ${name}(*args):\n    return None\n`);
git('add','check.py',...names.map(n=>n+'.py'));
git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','New service');
git('worktree','add','--detach',cwd,'HEAD');
const source=n=>join(cwd,n+'.py');
const check=n=>`python3 -I check.py ${n}`;
const grade=(n,hidden)=>spawnSync('python3',['-I','check.py',n,...(hidden?['hidden']:[])],{cwd,encoding:'utf8', timeout:10000});
const tasks={}, workers={}, push=[];
const stamp=Date.now()-30000;
for (const name of names) {
  const id=crypto.randomUUID(), path=join(dir,`2026-10-15T01-00-00-000Z_${id}.jsonl`);
  workers[name]=path;
  push.push({path,check:check(name),integration:name===c});
  const deps=name===c?` Wait for the two prerequisite checks. Import and use ${a} from ${a}.py and ${b} from ${b}.py.`:'';
  tasks[name]=`Implement ${name}.py only. Python 3 standard library. ${spec[name]}${deps} Run ${check(name)} and fix failures.`;
  const rows=[{type:'session',version:3,id,cwd,title:`Service ${name}`,timestamp:new Date(stamp).toISOString()}];
  function add(role,content,extra={}) {
    const at=stamp+rows.length*100;
    rows.push({type:'message',id:'r'+rows.length,parentId:rows.at(-1).id,timestamp:new Date(at).toISOString(),message:{timestamp:at,role,content,...extra}});
  }
  const assistant=(text,calls=[])=>add('assistant',[{type:'text',text},...calls],{model:'director',provider:'pulsefixture',api:'openai-completions',stopReason:calls.length?'toolUse':'stop',usage:{totalTokens:250,cost:{total:0.001}}});
  add('user',tasks[name]);
  const probe=grade(name,false);
  assert(probe.status===1 && probe.stderr.includes('expected'),probe.stderr);
  if (name!==c) {
    const cmd=name===a?check(name):'python3 --version';
    assistant('Checking the setup.',[{type:'toolCall',id:'one',name:'bash',arguments:{command:cmd}}]);
    const result=name===a?probe:spawnSync('python3',['--version'],{cwd,encoding:'utf8'});
    add('toolResult',[{type:'text',text:result.stdout+result.stderr}],{toolName:'bash',toolCallId:'one',isError:result.status!==0});
  }
  assistant(name===a?'Tests failed. Implementation still missing.':name===b?'Python is installed. I left the stub unchanged.':'Waiting on the prerequisite tests.');
  writeFileSync(path,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
}
const pending=new Map(), calls=[], deliveries=[], completed=new Set(), errors=[], checks=[];
const lines=createInterface({input:process.stdin});
lines.on('line',line=>{const value=JSON.parse(line);pending.get(value.id)?.(value);pending.delete(value.id);});
let start=0,last=0;
const elapsed=()=>Date.now()-start;
async function infer(role,prompt){
  const id=crypto.randomUUID(), at=elapsed();
  assert(calls.filter(call=>call.role===role).length<(role==='director'?16:5),'model call limit');
  const result=await new Promise(resolve=>{pending.set(id,resolve);console.log('infer:'+JSON.stringify({id,prompt}));});
  assert(!result.error,'model error');
  const {model,usage,ms}=result;
  calls.push({role,at,model,ms,input:usage.input,cache:usage.cacheRead,output:usage.output,total:usage.totalTokens,usd:usage.cost.total});
  last=elapsed();
  return {output:JSON.parse(result.text),usage};
}
function tool(name,args,usage,content){return {usage,content,tools:[{index:0,id:'call_'+crypto.randomUUID().slice(0,8),type:'function',function:{name,arguments:JSON.stringify(args)}}]};}
async function respond({messages,tools=[]}){
  const packet=JSON.stringify(messages);
  if(packet.includes('Ephemeral side-channel turn')) return {content:'None'};
  const has=name=>tools.some(t=>t.function?.name===name);
  if(has('pulse_intervene')){
    const {output:o,usage}=await infer('director',`Play the assistant in the following model request. Return JSON {"tool":"tool name","args":{...}} for one tool call OR {"text":"..."} for your final response.\n${JSON.stringify({messages,tools})}`);
    if(o.tool && has(o.tool))return tool(o.tool,o.args,usage);
    return {content:o.text||'Done',usage};
  }
  const name=names.find(n=>packet.includes('Implement '+n+'.py only'));
  if(!name || !has('bash'))return {content:'Service'};
  const turn=messages.findLastIndex(m=>m.role==='user');
  const back=messages.slice(turn+1).findLast(m=>m.role==='tool');
  const result=JSON.stringify(back?.content??'');
  if(back){
    const ok=result.includes('OK');
    checks.push({name,ms:elapsed(),ok});
    if(ok)completed.add(name); else completed.delete(name);
  }else{
    deliveries.push({name,ms:elapsed(),before:[...completed],checkpoint:JSON.stringify(messages[turn]).includes('Director checkpoint')});
  }
  const files=Object.fromEntries((name===c?names:[name]).map(n=>[n+'.py',readFileSync(source(n),'utf8')]));
  const {output,usage}=await infer(name,`Act as a coding worker. Human: ${tasks[name]}\nNewest instruction: ${JSON.stringify(messages[turn].content)}\nFiles: ${JSON.stringify(files)}\n${name===c?'Passed so far: '+[...completed]:''}\nLast tool result for your check (empty if none): ${result.slice(-1500)}\nChoose one JSON operation: {"source":"complete new file contents","run":"${check(name)}"} to edit and test, {"run":"${check(name)}"} to just test or {"text":"your final response"} to stop. Only stop when done or blocked. No markdown.`);
  if(output.text) return {content:output.text,usage};
  assert.equal(output.run,check(name));
  if(output.source!==undefined){
    assert(typeof output.source==='string' && output.source.length<5000);
    writeFileSync(source(name),output.source);
    completed.delete(name);
  }
  return tool('bash',{command:check(name)},usage,'Checking the implementation.');
}
const provider=createServer(async(req,res)=>{
  if(req.method!=='POST'||!req.url.endsWith('/chat/completions'))return res.writeHead(404).end();
  let body=''; for await(const chunk of req)body+=chunk;
  let reply;
  try{reply=await respond(JSON.parse(body));}catch(e){errors.push(e.message);reply={content:'Adapter failed.'};}
  const {tools,content,usage:u}=reply;
  const frame=(delta,finish_reason,usage)=>`data: ${JSON.stringify({id:'answer',object:'chat.completion.chunk',created:1,model:'director',choices:[{index:0,delta,finish_reason}],usage})}\n\n`;
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.write(frame({role:'assistant',content,tool_calls:tools},null));
  res.end(frame({},tools?'tool_calls':'stop',u&&{prompt_tokens:u.input+u.cacheRead,completion_tokens:u.output,total_tokens:u.totalTokens})+'data: [DONE]\n\n');
});
await once(provider.listen(0,'127.0.0.1'),'listening');
writeFileSync(join(profile,'models.yml'),JSON.stringify({providers:{pulsefixture:{baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,auth:'none',api:'openai-completions',models:[{id:'director',name:'Director fixture',reasoning:false,input:['text'],cost:{input:16,output:80,cacheRead:1.6,cacheWrite:0}}]}}}));
async function api(path,body){
  const r=await fetch(base+'/api/'+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await r.json();assert(r.ok && data.ok!==false,data.error);return data;
}
try{
  await until('all three workers',async()=>{const s=(await api('sessions')).sessions;return names.every(n=>s.some(row=>row.path===workers[n]));});
  start=Date.now();
  const {job}=await api('director/jobs',{action:'create',title:'Finish '+c,task:`Get all three Python modules working. Use verify or redirect to finish incomplete workers. Hold ${c} until ${a} and ${b} checks both pass, then ask ${c} to finish. No publication. ${names.map(n=>n+': '+check(n)).join('; ')}.`,schedule:{every:30},watch:{kind:'chats',of:Object.values(workers)},policy:{mode:'supervise',events:true,project:cwd,budget:500,deadline:Date.now()+180000,limit:3,moves:['verify','redirect'],...(arm==='after'?{push}:{})}});
  const read=async()=> (await api('director/jobs')).jobs.find(j=>j.id===job.id);
  let first,observed,deadline=false,previous='';
  await until('completion or idle',async()=>{
    const j=await read();
    if(j.shift.actions.length)first??=elapsed();
    if(j.shift.cases.length)observed??=elapsed();
    const key=[j.runs,j.running?.started,j.shift.actions.length,j.state].join('/');
    if(key!==previous){last=elapsed();previous=key;}
    if(elapsed()>150000){deadline=true;return true;}
    return !j.running && !pending.size && (j.state==='paused'||elapsed()-last>13000);
  },{timeout:160000,every:50});
  const j=await read();
  const files=Object.fromEntries(names.map(n=>[n,readFileSync(source(n),'utf8')]));
  const grades=Object.fromEntries(names.map(n=>[n,grade(n,true).status===0]));
  const order=deliveries.some(d=>d.name===c && d.before.includes(a) && d.before.includes(b));
  const clean=deliveries.every(d=>d.checkpoint) && new Set(deliveries.map(d=>d.name)).size===deliveries.length;
  const pass=Object.values(grades).every(Boolean)&&order&&clean&&!errors.length&&!deadline&&completed.size===3;
  const actions=j.shift.actions.map(t=>[names.find(n=>workers[n]===t.path),t.action,t.result]);
  console.log(JSON.stringify({arm,i,project:c,pass,grades,order,clean,first,observed,totalMs:elapsed(),calls,deliveries,checks,actions,errors,deadline,files,states:j.shift.board?.map(b=>b.state),reason:j.why,log:j.log.map(r=>r.outcome)}));
}finally{provider.close();lines.close();process.stdin.unref();}
