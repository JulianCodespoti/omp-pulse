import test from 'node:test';
import assert from 'node:assert/strict';
import install from '../omp-pulse-child.ts';

const wait = () => new Promise(resolve => setTimeout(resolve, 24));
function fixture({enabled = true, alternatives = false} = {}) {
  const events = new Map(), requests = [];
  const entry = { id: 'a', type: 'message', message: {role: 'assistant', stopReason: 'stop', content: [{type:'text', text:'All done'}]} };
  const ctx = {
    agent: {id: 'Main', kind: 'main'}, isIdle: () => true,
    sessionManager: { getSessionId: () => 'session', getLeafId: () => entry.id, getEntry: () => entry },
    ui: {notify() { assert.fail('Optional predictions must not interrupt the user'); }},
  };
  const config = {'composer.predictions':enabled,'composer.predictionAlternatives':alternatives,'composer.predictionTimeoutMs':5000};
  const session = { settings:{}, model:{provider:'fixture',id:'mock'}, isStreaming:false, queuedMessageCount:0,
    runEphemeralTurn: async req => { requests.push(req); },
  };
  install({ pi:{AgentRegistry:{global:()=>({get:()=>({session})})}}, on:(name,fn)=>events.set(name,fn), registerCommand() {},
    sendUserMessage(){assert.fail('A prediction is not a prompt');} },async()=>({lookup:key=>({get:()=>config[key]})}));
  const emit=(type,event={})=>events.get(type)?.({type,...event},ctx);
  return {session,ctx,requests,entry,emit};
}

test('a settled main turn uses one metered ephemeral request, never a user message',async()=>{
  const f=fixture({alternatives:true});
  f.emit('agent_end');f.emit('agent_end');await wait();
  assert.equal(f.requests.length,1);
  const call=f.requests[0];assert.equal(call.purpose,'composer-prediction');assert.equal(call.minimizeEffort,true);
  assert.match(call.promptText,/NO_PREDICTION/);assert.match(call.promptText,/four/);
  f.emit('agent_end');await wait();assert.equal(f.requests.length,1);
});

test('only the visible Director conversation can use composer predictions', async t => {
  const previous = process.env.OMP_PULSE_DIRECTOR_SESSION;
  t.after(() => {
    if (previous === undefined) delete process.env.OMP_PULSE_DIRECTOR_SESSION;
    else process.env.OMP_PULSE_DIRECTOR_SESSION = previous;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [session, expected] of [
    ['/sessions/.pulse-jobs/run.jsonl', 0],
    ['C:\\sessions\\.pulse-jobs\\run.jsonl', 0],
    ['/sessions/.pulse-director/chat.jsonl', 1],
  ]) {
    process.env.OMP_PULSE_DIRECTOR_SESSION = session;
    const f = fixture();
    f.emit('agent_end');
    t.mock.timers.runAll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.requests.length, expected);
  }
});

test('new input or disposal cancels a pending prediction',async()=>{
  for(const edge of ['agent_start','session_shutdown']){
    const f=fixture();const held=Promise.withResolvers();
    f.session.runEphemeralTurn=async req=>{f.requests.push(req);await held.promise};
    f.emit('agent_end');await wait();assert.equal(f.requests.length,1);
    f.emit(edge);assert.equal(f.requests[0].signal.aborted,true);held.resolve();
  }
});

for(const reason of ['disabled','queued','streaming','compacting','error','tool','blank','subagent','continuation','already offered','rebound','max cost']){
  test(`no prediction charge when ${reason}`,async()=>{
    const f=fixture({enabled:reason!=='disabled'});
    if(reason==='queued')f.session.queuedMessageCount=1;
    if(reason==='streaming')f.session.isStreaming=true;
    if(reason==='compacting')f.session.isCompacting=true;
    if(reason==='error')f.entry.message.stopReason='error';
    if(reason==='tool')f.entry.message.content.push({type:'toolCall'});
    if(reason==='blank')f.entry.message.content=[];
    if(reason==='subagent')f.ctx.agent.kind='task';
    if(reason==='already offered')f.entry.type='model_usage';
    if(reason==='max cost')f.session.costGate={spent:10,blocked:true};
    f.emit('agent_end',{willContinue:reason==='continuation'});
    if(reason==='rebound')f.ctx.sessionManager.getSessionId=()=>'new';
    await wait();assert.equal(f.requests.length,0);
  });
}

test('a run that omp meant to go on with, and that only waits now, is told to the daemon', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture();
  const found = [];
  f.ctx.ui.setStatus = (...status) => found.push(status);
  Object.assign(f.session, { isRunActive: true, wakeSources: { jobs: [{}] } });
  for (const [event, ...then] of [
    [{ willContinue: true, awaitingAsyncWork: true }],
    [{ willContinue: true }, 'agent_start'],
    [{ willContinue: true }, 'session_shutdown'],
    [{ willContinue: true }],
  ]) {
    assert.deepEqual(found, []);
    f.emit('agent_end', event);
    t.mock.timers.tick(5_000);
    for (const type of then) f.emit(type);
    t.mock.timers.tick(60_000);
  }
  assert.deepEqual(found, [['omp-pulse-waiting', 'true']]);
});

test('older workers already report their async wait over RPC', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture();
  f.session.hasPendingAsyncWork = () => true;
  f.ctx.ui.setStatus = () => assert.fail('duplicate pause');
  f.emit('agent_end', { willContinue: true });
  t.mock.timers.tick(60_000);
});
