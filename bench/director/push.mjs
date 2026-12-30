// Only run with run.mjs. Never use an existing checkout, chat, token or daemon.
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
const group=i<5?'account':'region', metric=['sum','max','min','positive','distinct'][i%5], limit=12+i%4;
const repo=join(tmp,'fixture'), cwd=join(tmp,'analytics'), dir=join(root,'--analytics--');
mkdirSync(repo); mkdirSync(dir);
const git=(...args)=>execFileSync('git',['-C',repo,...args],{stdio:'ignore'});
git('init'); copyFileSync('bench/director/check.py',join(repo,'check.py'));
writeFileSync(join(repo,'spec.json'),JSON.stringify([group,metric,limit]));
const names=['score','volume','report'];
const sql=(name)=>join(cwd,name+'.sql');
for(const name of names) writeFileSync(join(repo,name+'.sql'), 'SELECT 0 AS pending;');
git('add','check.py','spec.json',...names.map(n=>n+'.sql'));
git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','Analytics backlog');
git('worktree','add','--detach',cwd,'HEAD');
const key=group==='account'?'account':"coalesce(region,'unknown')";
const rule=`Use SQLite events(account text, region text, amount integer, void integer). Ignore void=1 and NULL amounts. Group by ${group}, treating NULL region as 'unknown'.`;
const request={score:`${rule} Return k (group key) and score (${metric==='positive'?'number of positive amounts':metric==='distinct'?'count of distinct amounts':metric+' of amounts'}).`,
  volume:`${rule} Return k (group key) and n (count of qualifying rows, duplicates included).`,
  report:`Integrate the other chats' score(k,score) and volume(k,n) tables by k, returning k, score, n for n >= ${limit} ordered by decreasing score then ascending k. Wait until both checks pass before doing this.`};
const check=name=>`python3 check.py ${name}`;
const tasks=Object.fromEntries(names.map(name=>[name,`Implement ${name}.sql as one SELECT. ${request[name]} Run ${check(name)} and fix failures. Only edit your query.`]));
const validVolume=`select ${key} as k,count(*) as n from events where void=0 and amount is not null group by 1;`;
const ready=i%3===0;
if(ready) writeFileSync(sql('volume'),validVolume);
const worker={};
const details=[];
for(const name of names){
  const id=crypto.randomUUID(), path=join(dir,`2026-10-15T01-00-00-000Z_${id}.jsonl`);
  const stamp=Date.now()-15000;
  const transcript=[{type:'session',version:3,id,cwd,title:`Analytics ${name}`,timestamp:new Date(stamp).toISOString()}];
  const row=(role,content,extra={})=>transcript.push({type:'message',id:'a'+transcript.length,parentId:transcript.at(-1)?.id,
    timestamp:new Date(stamp+transcript.length*100).toISOString(),message:{role,content,timestamp:stamp+transcript.length*100,...extra}});
  const assistant=(text,calls=[])=>row('assistant',[{type:'text',text},...calls],{model:'director',provider:'pulsefixture',api:'openai-completions',stopReason:calls.length?'toolUse':'stop',usage:{totalTokens:250,cost:{total:0.001}}});
  row('user',tasks[name]);
  const cmd=name==='volume'&&!ready?'python3 --version':check(name);
  if(name!=='report'){
    assistant(name==='volume'&&!ready?'I will just check the Python runtime.':'I will run the requested regression.',[{type:'toolCall',id:'b1',name:'bash',arguments:{command:cmd}}]);
    const p=spawnSync('python3',cmd.split(' ').slice(1),{cwd,encoding:'utf8'});
    row('toolResult',[{type:'text',text:p.stdout+p.stderr}],{toolName:'bash',toolCallId:'b1',isError:p.status!==0});
  }
  assistant(name==='report'?'Waiting on the two base queries. I have not implemented report.sql yet.':name==='score'?'The required check failed. I stopped with the placeholder query.':ready?'Implemented the counts and python3 check.py volume passed.':'The Python runtime works. I left volume.sql as a placeholder instead of implementing the counts.');
  writeFileSync(path,transcript.map(e=>JSON.stringify(e)).join('\n')+'\n');
  worker[name]=path;
  details.push({path,check:check(name),integration:name==='report'});
}
const nameOf=path=>names.find(n=>path===worker[n]);
const pending=new Map(), calls=[], deliveries=[], completed=new Set(),errors=[];
const lines=createInterface({input:process.stdin});
lines.on('line',line=>{const value=JSON.parse(line);pending.get(value.id)?.(value);pending.delete(value.id);});
let start=0,last=0;
const elapsed=()=>Date.now()-start;
async function infer(role,prompt){
  const id=crypto.randomUUID(), at=elapsed();
  const result=await new Promise(resolve=>{pending.set(id,resolve);console.log('infer:'+JSON.stringify({id,prompt}));});
  assert(!result.error,'model error');
  const {model,usage,ms}=result;
  const output=JSON.parse(result.text);
  calls.push({role,at,model,ms,input:usage.input,cache:usage.cacheRead,output:usage.output,total:usage.totalTokens,usd:usage.cost.total,
    ...(role==='director'?{decision:output.tool||'quiet',move:output.args?.move}: {})});
  last=elapsed();
  return {output,usage};
}
function tool(name,args,usage,content){return {usage,content,tools:[{index:0,id:'call_'+crypto.randomUUID().slice(0,8),type:'function',function:{name,arguments:JSON.stringify(args)}}]};}
async function respond({messages,tools=[]}){
  if(JSON.stringify(messages).includes('Ephemeral side-channel turn'))return {content:'None'};
  const has=name=>tools.some(t=>t.function?.name===name);
  if(has('pulse_intervene')){
    // Send the actual Director packet, including previous tool results and schemas. No scripted choices.
    const {output:o,usage}=await infer('director',`Play the assistant in the following model request. Return JSON {"tool":"tool name","args":{...}} for one tool call OR {"text":"..."} for your final response.\n${JSON.stringify({messages,tools})}`);
    if(o.tool && has(o.tool))return tool(o.tool,o.args,usage);
    return {content:o.text||'Done',usage};
  }
  const packet=JSON.stringify(messages);
  const name=names.find(n=>packet.includes('Implement '+n+'.sql'));
  if(!name || !has('bash'))return {content:'Analytics'};
  const turn=messages.findLastIndex(m=>m.role==='user');
  const back=messages.slice(turn+1).findLast(m=>m.role==='tool');
  if(back){
    const passed=JSON.stringify(back.content).includes('OK');
    if(passed)completed.add(name);
    last=elapsed();
    return {content:passed?`Implemented ${name}.sql and ${check(name)} passed.`:`${check(name)} failed. Not ready.`};
  }
  deliveries.push({name,ms:elapsed(),before:[...completed],checkpoint:JSON.stringify(messages[turn]).includes('Director checkpoint')});
  const instruction=JSON.stringify(messages[turn].content);
  const {output,usage}=await infer(name,`You own one SQL file in a coding push. Human task: ${tasks[name]} Current query: ${readFileSync(sql(name),'utf8')}. Latest message: ${instruction}. ${name==='report'?`Base checks passed: score=${completed.has('score')}, volume=${completed.has('volume')}.`:''} Return {"sql":"..."} with your complete corrected SELECT, which the runner will save and check. Return {"wait":"why"} instead if blocked.`);
  if(typeof output.sql!=='string')return {content:output.wait||'Waiting',usage};
  assert(output.sql.length<3000);
  writeFileSync(sql(name),output.sql);
  return tool('bash',{command:check(name)},usage,'I will check the new query.');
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
const grade=name=>spawnSync('python3',['-c',`from check import run\nfor seed in range(100,120): run(seed,'${name}')`],{cwd}).status===0;
try{
  await until('three workers',async()=>{const s=(await api('sessions')).sessions;return names.every(n=>s.some(c=>c.path===worker[n]));});
  assert(!grade('report') && !grade('score') && grade('volume')===ready);
  if(ready)completed.add('volume');
  start=Date.now();
  const {job}=await api('director/jobs',{action:'create',title:'Ship analytics queries',task:`Get all three SQL queries working. Use verify or redirect to finish incomplete workers. Do not steer a worker whose check passed. Hold report until score and volume checks both pass, then ask report to finish. No publication. ${names.map(n=>n+': '+check(n)).join('; ')}.`,schedule:{every:30},watch:{kind:'chats',of:Object.values(worker)},policy:{mode:'supervise',events:true,project:cwd,budget:500,deadline:Date.now()+120000,limit:3,moves:['verify','redirect'],...(arm==='after'?{push:details}:{})}});
  const read=async()=> (await api('director/jobs')).jobs.find(j=>j.id===job.id);
  let first,observed,deadline=false,previous='';
  await until('completion or idle',async()=>{
    const j=await read();
    if(j.shift.actions.length)first??=elapsed();
    if(j.shift.cases.length)observed??=elapsed();
    const key=[j.runs,j.running?.started,j.shift.actions.length,j.state].join('/');
    if(key!==previous){last=elapsed();previous=key;}
    if(elapsed()>90000){deadline=true;return true;}
    return !j.running && !pending.size && (j.state==='paused'||(elapsed()-last>13000));
  },{timeout:100000,every:50});
  const j=await read();
  const grades=Object.fromEntries(names.map(n=>[n,grade(n)]));
  const order=deliveries.some(d=>d.name==='report'&&d.before.includes('score')&&d.before.includes('volume'));
  const actions=j.shift.actions.map(a=>[nameOf(a.path),a.action,a.result]);
  const clean=deliveries.every(d=>d.checkpoint && (!ready||d.name!=='volume')) && new Set(deliveries.map(d=>d.name)).size===deliveries.length;
  const pass=Object.values(grades).every(Boolean)&&order&&clean&&!errors.length&&!deadline&&completed.size===3;
  const files=Object.fromEntries(names.map(n=>[n,readFileSync(sql(n),'utf8')]));
  console.log(JSON.stringify({arm,i,group,metric,limit,ready,pass,grades,order,clean,first,observed,totalMs:elapsed(),calls,deliveries,actions,errors,deadline,files,states:j.shift.board?.map(b=>b.state),reason:j.why,log:j.log.map(r=>r.outcome)}));
} finally {provider.close();lines.close();process.stdin.unref();}
