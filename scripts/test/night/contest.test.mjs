import test from 'node:test';
import assert from 'node:assert/strict';
import { schedule, decide } from './contest.mjs';

const plan = n => ({items:Array.from({length:n},(_,i)=>({id:`agent${i}`,needs:[]})), guards:[{id:'no-loss'}]});
function experiment(p, measure) {
  return decide(p,schedule(p).map(t=>({...t,checks:Object.fromEntries(t.tests.map(k=>[k,{status:measure(t.selected,k) ?? (k==='no-loss' || t.selected.includes(k) ? 'pass':'red')}]))})));
}
test('ten candidates, all pairs and the real full stack, not a sum of solo scores',()=>{
  let r=experiment(plan(10),()=>{});
  assert.equal(r.measured,57); assert.equal(r.comparable.length,45); assert.equal(r.winner.selected.length,10); assert(r.optimal);
  r=experiment(plan(10),(s,k)=>s.length===10&&k==='no-loss'?'fail':undefined);
  assert.equal(r.winner.selected.length,2); assert(!r.optimal);
});
test('two improvements together lose a guard; even an otherwise green stack is vetoed',()=>{
  const r=experiment(plan(3),(s,k)=>s.join()==='agent0,agent1'&&k==='no-loss'?'fail':undefined);
  assert.deepEqual(r.interactions[0].lost,[{test:'no-loss',states:['pass','pass','pass','fail']}]);
  assert.equal(r.winner.name,'agent0+agent2'); assert.equal(r.measured,8); assert(r.optimal);
});
test('a timeout or wrong failure is not a reproduction',()=>{
  for (const bad of ['unknown','pass','fail']) assert(!experiment(plan(2),(s,k)=>!s.length&&k==='agent0'?bad:undefined).qualified.includes('agent0'));
  const r=experiment(plan(2),(s,k)=>s.length===2&&k==='no-loss'?'unknown':undefined);
  assert.equal(r.interactions.length,0); assert.equal(r.unknown.length,1); assert(!r.optimal);
});
test('prerequisites are held constant and are never claimed as independently varied',()=>{
  const p=plan(3); p.items[2].needs=['agent1']; const r=experiment(p,()=>{});
  assert.deepEqual(r.dependent,[['agent1','agent2']]); assert.equal(r.winner.selected.length,3);
});
test('exhaustive mode can retain a larger subset after a loss',()=>{
  const r=experiment({...plan(4),exhaustive:true},(s,k)=>s.includes('agent0')&&s.includes('agent2')&&k==='agent2'?'red':undefined);
  assert.equal(r.measured,16); assert.equal(r.winner.selected.length,3); assert(r.optimal);
});
