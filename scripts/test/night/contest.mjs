#!/usr/bin/env node
// One locked experiment. No execution of instructions in findings, no changes to
// the caller's index, and no merge permissions. See README.md.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = data => createHash('sha256').update(data).digest('hex');
const read = f => JSON.parse(readFileSync(f));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const ok = (value, message) => assert(value, message);
const unique = xs => [...new Set(xs)];
const cleanEnv = { ...process.env };
for (const k of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'OMP_PULSE_TEST_MODEL', 'OMP_PULSE_TEST_BIN', 'OMP_PULSE_TEST_CLIENT', 'GH_TOKEN', 'GITHUB_TOKEN']) delete cleanEnv[k];
function exec(bin, args, opts = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', env: cleanEnv, maxBuffer: 32e6, ...opts });
  ok(!r.error && r.status === 0, `${bin} ${args[0]}: ${r.error?.message ?? r.stderr?.slice(-300)}`);
  return r.stdout.replace(/\n$/, '');
}
const git = (...args) => exec('git', args);
function pin(ref) {
  ok(/^[a-f0-9]{8,40}$/.test(ref), 'use a reviewed commit, not a moving branch');
  return git('rev-parse', '--verify', ref + '^{commit}');
}
const key = ids => [...ids].sort().join('+') || 'base';
function close(plan, ids) {
  const s = new Set(ids);
  for (const id of s) for (const dep of plan.items.find(i => i.id === id).needs) s.add(dep);
  return plan.items.map(i => i.id).filter(id => s.has(id));
}
function pairs(ids) { return ids.flatMap((a, i) => ids.slice(i + 1).map(b => [a, b])); }
function schedule(plan) {
  const ids = plan.items.map(i => i.id), variants = new Map();
  function add(include, probes = []) {
    const selected = close(plan, include), name = key(selected);
    const tests = unique([...(variants.get(name)?.tests ?? []), ...selected, ...probes, ...plan.guards.map(g => g.id)]);
    variants.set(name, { name, selected, tests });
  }
  add([]);
  for (const i of plan.items) { add(i.needs, [i.id]); add([i.id]); }
  // For A+B we need the same background on all four sides, including
  // prerequisites of either agent. Never infer independence from different files.
  for (const [a,b] of pairs(ids)) {
    const bg = close(plan, [a,b]).filter(x => x !== a && x !== b);
    for (const extra of [[], [a], [b], [a,b]]) add([...bg,...extra]);
  }
  add(ids);
  for (const extra of plan.extra ?? []) add(extra);
  if (plan.exhaustive) for (let m = 0; m < 2 ** ids.length; m++) add(ids.filter((_,i) => m & (1 << i)));
  return [...variants.values()];
}
function lock(input, folder) {
  const plan = { base: pin(input.base), items: [], guards: [], exhaustive: !!input.exhaustive };
  ok(input.items.length > 0 && input.items.length <= 10 && input.guards?.length, '1-10 candidates and a shared guard required');
  const seen = new Set(['base']);
  for (const i of [...input.items, ...input.guards]) {
    const {id, suite} = i, guard = input.guards.includes(i);
    ok(/^[a-z][a-z0-9-]*$/.test(id) && !seen.has(id) && (i.needs ?? []).every(x => x !== 'base' && seen.has(x)), 'duplicate, cyclic or unordered candidate ' + id);
    seen.add(id);
    ok(/^e2e\/(browser|omp|daemon)\/verify-[a-z0-9-]+\.mjs$/.test(suite) ||
      /^(web|extensions|scripts|website)\/[a-z0-9/-]+\.test\.mjs$/.test(suite), 'use a named e2e or node:test probe');
    const before = pin(i.before), probe = git('rev-parse', `${before}:${suite}`);
    if (guard) { plan.guards.push({id, suite, before, probe}); continue; }
    const after = pin(i.after);
    git('merge-base','--is-ancestor',before,after);
    const paths = git('diff','--name-only',before,after).split('\n');
    ok(paths.every(path => !/^([.]github|e2e|scripts\/test|scripts\/release\/build-part[.]sh|scripts\/release\/release-id[.]sh)(\/|$)/.test(path) && !path.includes('/test/') && !path.endsWith('.test.mjs') && path && path!==suite), 'split tests or infrastructure out of ' + id);
    ok(typeof i.red==='string' && i.red.length >= 8 && i.reviewed === true, 'needs a specific assertion and private review: ' + id);
    const finding = readFileSync(join(folder, id+'.md'), 'utf8');
    const verdict = readFileSync(join(folder, id+'.verdict.md'), 'utf8');
    ok(/^Status: ready\b/im.test(finding) && /^# Confirmed\b/i.test(verdict) && verdict.includes(after.slice(0,8)) && finding.includes(after.slice(0,8)), 'no matching ready finding and confirmation: '+ id);
    plan.items.push({id, suite, before, after, probe, red:i.red, needs:i.needs ?? [], included:!!i.included, paths});
  }
  plan.extra = input.extra ?? [];
  for (const extra of plan.extra) ok(extra.every(id=>plan.items.some(i=>i.id===id)), 'unknown candidate');
  return plan;
}
// For a retrospective, undo only the named patches in reverse order. Reapplying
// them must reconstruct the actual candidate, not a similar source checkout.
function compose(plan, selected, tmp) {
  const env = {...cleanEnv, GIT_INDEX_FILE: join(tmp, 'index')};
  const index = (...args) => exec('git', args, {env});
  index('read-tree',plan.base);
  const apply = (from,to) => {
    const patch = exec('git',['diff','--binary','--full-index','--no-ext-diff','--no-textconv',from,to]);
    exec('git',['apply','--cached','--3way','--whitespace=nowarn','-'], {env, input:patch+'\n'});
  };
  for (const i of [...plan.items].reverse()) if (i.included) apply(i.after,i.before);
  for (const i of plan.items) if (selected.includes(i.id)) apply(i.before,i.after);
  const tree = index('write-tree');
  if (plan.items.every(i => i.included && selected.includes(i.id))) ok(tree === git('rev-parse',plan.base+'^{tree}'), 'stack does not reconstruct the proposed tree');
  return {tree, checkout: dir => index('checkout-index','--all','--prefix='+dir+'/')};
}
function measure(plan, task, out, experiment) {
  const temp = mkdtempSync(join(tmpdir(),'pulse-combination-'));
  const start = performance.now();
  const result = {experiment, ...task, checks:{}};
  try {
    const source = compose(plan, task.selected, temp);
    const cwd = join(temp,'src'); mkdirSync(cwd); source.checkout(cwd);
    result.tree = source.tree;
    const local = (...args) => exec(args.shift(),args,{cwd});
    // The browser harness asks Git for ignored files when recording coverage.
    local('git','init','-q');
    for (const part of ['daemon','client']) result[part] = local('scripts/release/release-id.sh',part);
    const bin = `target/parts/omp-pulse-${result.daemon}`;
    mkdirSync(join(cwd,'target/parts'), {recursive:true});
    if (existsSync(bin)) exec('cp',['--reflink=auto',bin,join(cwd,bin)]);
    else if (task.tests.some(id=>[...plan.items,...plan.guards].find(t=>t.id===id).suite.startsWith('e2e/'))) ok(process.env.GITHUB_ACTIONS === 'true', 'cold daemon: run on hosted workers');
    // The test runner calls packages.sh itself. Use an isolated installation
    // even for Vite's generated modules. No symlink to a maintainer checkout.
    if (existsSync('web/node_modules/.package-lock.json') && hash(readFileSync('web/package-lock.json')) === hash(readFileSync(join(cwd,'web/package-lock.json')))) {
      exec('cp',['-a','--reflink=auto','web/node_modules',join(cwd,'web/')]);
      local('touch','web/node_modules/.package-lock.json');
    }
    for (const id of task.tests) {
      const test = [...plan.items,...plan.guards].find(i => i.id === id);
      const file = join(cwd,test.suite);
      const blob = spawnSync('git',['cat-file','blob',test.probe],{env:cleanEnv});
      ok(blob.status === 0 && git('rev-parse',`${test.before}:${test.suite}`) === test.probe, 'missing or changed probe');
      writeFileSync(file,blob.stdout);
      ok(hash(readFileSync(file)) === hash(blob.stdout),'wrong probe bytes');
      const t = performance.now();
      const e2e = test.suite.startsWith('e2e/');
      const r = spawnSync(e2e ? 'e2e/run.sh' : process.execPath,
        e2e ? ['--jobs','1','--verbose',test.suite] : ['--test','--test-reporter=tap',test.suite],
        {cwd,env:cleanEnv,timeout:180000,encoding:'utf8',maxBuffer:16e6});
      const log = (r.stdout ?? '') + (r.stderr ?? '');
      const passed = e2e ? /e2e: 1 passed, 0 failed/.test(log) : /# pass [1-9]/.test(log) && /# fail 0/.test(log);
      const failed = e2e ? /e2e: 0 passed, 1 failed/.test(log) : /# fail [1-9]/.test(log);
      const assertion = /AssertionError|FAIL  |ERR_ASSERTION/.test(log);
      const targeted = test.red && log.split('\n').some(line => line.includes(test.red) && /FAIL |AssertionError|not ok|error:/.test(line));
      const status = r.status === 0 && passed ? 'pass' : r.status !== 1 || !failed || !assertion ? 'unknown'
        : targeted ? 'red' : 'fail';
      // Don't upload stdout (paths, tokens or chat text). The job link, test
      // blob and source tree are enough to rerun the exact cell for diagnosis.
      result.checks[id] = {status, code:r.status, ms:Math.round(performance.now()-t), logHash:hash(log), probe:test.probe};
      console.log(`PROOF: ${task.name} ${id} ${status}`);
    }
  } catch (e) { result.error = e.message.startsWith('git apply') ? 'conflict' : 'incomplete'; console.error(task.name, result.error, e.message.slice(0,130)); }
  finally { rmSync(temp,{recursive:true,force:true}); }
  result.ms = Math.round(performance.now()-start);
  save(join(out,task.name+'.json'),result);
}
function decide(plan, results) {
  const ids = plan.items.map(i => i.id), guards = plan.guards.map(i => i.id);
  const byKey = new Map(results.map(r => [r.name,r]));
  const status = (include,id) => byKey.get(key(close(plan,include)))?.checks[id]?.status ?? 'missing';
  const pass = (include,tests) => tests.every(id => status(include,id) === 'pass');
  const qualified = plan.items.filter(i => status(i.needs,i.id)==='red' && pass(i.needs,guards) && pass([i.id],[...close(plan,[i.id]),...guards])).map(i => i.id);
  const interactions = [], unknown = [], comparable = [];
  for (const [a,b] of pairs(ids)) {
    const both = close(plan,[a,b]), bg = both.filter(i => i!==a && i!==b);
    const variants = [bg,close(plan,[...bg,a]),close(plan,[...bg,b]),both];
    if (unique(variants.map(key)).length < 4) continue; // a dependency, not a contrast
    const lost = [], unresolved = [];
    for (const test of [...both,...guards]) {
      const owner = test===a ? 1 : test===b ? 2 : null;
      const control = owner ? [owner] : [0,1,2];
      const states = variants.map(ids => status(ids,test));
      if (control.some(i => states[i] !== 'pass') || !['pass','red','fail'].includes(states[3])) unresolved.push(test);
      else if (states[3] !== 'pass') lost.push({test,states});
    }
    const contrast = {a,b,background:bg,cells:variants.map(key)};
    if (lost.length) interactions.push({...contrast,lost});
    if (unresolved.length) unknown.push({...contrast,unresolved});
    if (!lost.length && !unresolved.length) comparable.push([a,b]);
  }
  const green = results.filter(r => !r.error && r.selected.every(i => qualified.includes(i)) && pass(r.selected,[...r.selected,...guards]));
  // Every proposed winner must have run as a whole. A collection of green
  // pairs is not evidence for the triple. Never let a timeout improve a rank.
  const eligible = green.filter(r => ![...unknown,...interactions].some(p=>[p.a,p.b].every(id=>r.selected.includes(id))));
  eligible.sort((a,b) => b.selected.length-a.selected.length || a.name.localeCompare(b.name));
  const best = eligible[0];
  const dependent = pairs(ids).filter(([a,b]) => close(plan,[a]).includes(b) || close(plan,[b]).includes(a));
  const unresolved = results.filter(r => r.error || Object.values(r.checks).some(c=>c.status==='unknown')).map(r=>r.name);
  const feasible=[];
  for (let mask=1; mask<2**ids.length; mask++) {
    const set=ids.filter((_,i)=>mask & (1<<i));
    if (set.length <= (best?.selected.length ?? 0) || byKey.has(key(set)) || !set.every(i=>qualified.includes(i))) continue;
    if (key(close(plan,set))!==key(set) || [...unknown,...interactions].some(p=>set.includes(p.a)&&set.includes(p.b))) continue;
    feasible.push(set);
  }
  feasible.sort((a,b)=>b.length-a.length);
  return {next:feasible.filter(s=>s.length===feasible[0]?.length), qualified, interactions, unknown, comparable, dependent, unresolved, measured: results.length, eligible:eligible.map(r=>r.name),
    winner:best ? {name:best.name,selected:best.selected,tree:best.tree,client:best.client,daemon:best.daemon} : null,
    optimal:!!best && !unresolved.length && !feasible.length && !unknown.length && qualified.length===ids.length};
}
function main([cmd, input, out, option = '1/1']) {
  if (cmd==='lock') return save(out,lock(read(input),resolve(option)));
  const plan=read(input), tasks=schedule(plan), experiment=hash(JSON.stringify([plan.base,plan.items,plan.guards,hash(readFileSync(fileURLToPath(import.meta.url)))]));
  if (cmd==='trees') {
    const tmp = mkdtempSync(join(tmpdir(),'night-index-'));
    try {
      const trees = tasks.map(t => ({...t,tree:compose(plan,t.selected,tmp).tree}));
      save(out,trees);
      console.log(`${tasks.length} trees, ${trees.reduce((s,t)=>s+t.tests.length,0)} checks`);
    } finally { rmSync(tmp,{recursive:true,force:true}); }
  } else if (cmd==='run') {
    const [n,N]=option.split('/').map(Number);
    ok(Number.isInteger(n)&&Number.isInteger(N)&&n>=1&&n<=N,'shard i/n');
    mkdirSync(out,{recursive:true});
    // Keep the full candidate and the base off the same worker. Use stable
    // assignments so the same locked plan can be resumed on any runner.
    const load=Array(N).fill(0);
    const assigned=tasks.toSorted((a,b)=>b.tests.length-a.tests.length).filter(t=>{
      const i=load.indexOf(Math.min(...load));
      load[i]+=1+t.tests.length;
      return i===n-1;
    });
    for (const task of assigned) {
      if (existsSync(join(out,task.name+'.json'))) {
        const previous=read(join(out,task.name+'.json'));
        ok(previous.experiment===experiment && previous.name===task.name,'cannot reuse stale evidence');
        assert.deepEqual(previous.tests,task.tests);
      } else measure(plan,task,out,experiment);
    }
  } else if (cmd==='rank') {
    const results=tasks.map(task=>{
      const r=read(join(out,task.name+'.json'));
      ok(r.experiment===experiment && r.name===task.name && key(r.selected)===task.name,'stale or wrong result '+task.name);
      assert.deepEqual(r.tests,task.tests);
      assert.deepEqual(r.selected,task.selected);
      if (!r.error) for (const id of task.tests) {
        const check=r.checks[id];
        ok(check?.probe===[...plan.items,...plan.guards].find(t=>t.id===id).probe, 'wrong probe');
        ok(check.status==='unknown' || (check.status==='pass' ? check.code===0 : ['red','fail'].includes(check.status) && check.code===1), 'status does not match exit code');
      }
      return r;
    });
    const tmp = mkdtempSync(join(tmpdir(),'night-rank-'));
    try {
      for (const r of results) if (!r.error) ok(r.tree===compose(plan,r.selected,tmp).tree,'source mismatch: '+r.name);
    } finally { rmSync(tmp,{recursive:true,force:true}); }
    const result=decide(plan,results);
    console.log(JSON.stringify({experiment,...result,workerMs:results.reduce((s,r)=>s+r.ms,0)},null,2));
    if (!result.winner?.selected.length) process.exitCode=1;
  } else throw new Error('lock input.json plan.json findings-dir | run plan.json results [i/n] | rank plan.json results');
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) main(process.argv.slice(2));
export { schedule, decide };
