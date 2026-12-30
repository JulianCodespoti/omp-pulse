// Opt-in only. The daemon, extension and workers run with the harness's empty
// profile. A separate, tool-less model receives synthetic tasks over pipes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const [arm, input] = process.argv.slice(2);
assert(['before','after'].includes(arm) && /^([0-9],)*[0-9]$/.test(input), 'run.mjs before|after 0,1,...,9');
assert(process.env.DIRECTOR_BENCH_MODEL, 'Set DIRECTOR_BENCH_MODEL explicitly. Uses model allowance.');
const cwd = mkdtempSync(join(tmpdir(), 'pulse-inference-'));
const env = {...process.env};
for (const k of Object.keys(env)) if (/^(PI_(SESSION|TOUCH|TOOL_CALL)|OMP_PULSE_)/.test(k)) delete env[k];
let calls=0;
async function answer(prompt) {
  assert(++calls<=160 && prompt.length<60000);
  const start=Date.now();
  const model = spawn('omp', ['-p','--no-tools','--no-session','--no-extensions','--no-context-files','--no-rules',
    '--no-title','--no-skills','--session-dir',cwd,'--max-time=45','--max-cost=0.20','--mode=json','--thinking=low',
    '--model',process.env.DIRECTOR_BENCH_MODEL,'--system-prompt','Respond with just the requested JSON object. No markdown.'],
    {cwd,env,stdio:['pipe','pipe','ignore']});
  model.stdin.end(prompt);
  const exit=once(model,'close');
  let result;
  for await (const line of createInterface({input:model.stdout})) {
    if (!line.startsWith('{')) continue;
    const {type,message:m}=JSON.parse(line);
    if (type==='message_end' && m.role==='assistant' && m.stopReason==='stop') {
      const text=m.content.filter(c=>c.type==='text').map(c=>c.text).join('');
      result={text,model:m.model,usage:m.usage,ms:Date.now()-start};
    }
  }
  await exit;
  assert(result,'inference failed');
  return result;
}
try {
  for(const i of input.split(',')) {
    const daemon=spawn('e2e/with-test-daemon.sh',['--isolated-agent','node','bench/director/push.mjs',arm,i],{
      env:{...env, OMP_BIN:resolve('e2e/lib/director-omp.sh'),OMP_PULSE_TEST_BIN:process.env.OMP_PULSE_TEST_BIN,
        OMP_PULSE_TEST_CLIENT:process.env.OMP_PULSE_TEST_CLIENT},stdio:['pipe','pipe','inherit']});
    const ended=once(daemon,'close');
    for await(const line of createInterface({input:daemon.stdout})) {
      if(line.startsWith('infer:')) {
        const {id,prompt}=JSON.parse(line.slice(6));
        answer(prompt).then(a=>daemon.stdin.write(JSON.stringify({id,...a})+'\n')).catch(e=>{
          console.error(e.message); daemon.stdin.write(JSON.stringify({id,error:true})+'\n');
        });
      } else if(line.startsWith('{')) console.log(line);
    }
    assert.equal((await ended)[0],0);
  }
} finally { rmSync(cwd,{recursive:true,force:true}); }
