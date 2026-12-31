#!/usr/bin/env node
// Render only a validated ranking. No session text or raw logs in this page.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { schedule } from './contest.mjs';

const [dir,dest] = process.argv.slice(2);
const read = (...f)=>JSON.parse(readFileSync(join(dir,...f)));
const plan=read('plan.json'), rank=read('result.json'), workers=read('workers.json');
assert.deepEqual(rank, JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('contest.mjs',import.meta.url)), 'rank',join(dir,'plan.json'),join(dir,'cells')])));
const cells=schedule(plan).map(t=>read('cells',t.name+'.json'));
const secs=ms=>Math.round(ms/1000);
const review=process.argv[4] ? JSON.parse(readFileSync(process.argv[4])) : null;
const hosted=review?.original ?? rank;
assert.equal(hosted.experiment,rank.experiment);
const esc=v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const describe=x=>x.length?x.map(esc).join(' + '):'Control';
const checks=[...plan.items,...plan.guards];
const jobs=workers.jobs.map(j=>Date.parse(j.completedAt)-Date.parse(j.startedAt));
const elapsed=secs(Date.parse(workers.updatedAt)-Date.parse(workers.startedAt));
const verdicts=cells.flatMap(c=>Object.values(c.checks));
const count=status=>verdicts.filter(c=>c.status===status).length;
const title=rank.optimal?'Best under the checks below':'Best measured so far';
const table=cells.map(c=>`<details><summary>${esc(c.error??'')} ${describe(c.selected)} <span>${secs(c.ms)} s</span></summary>
<small>Tree ${esc(c.tree)}<br>Client ${esc(c.client)} · Daemon ${esc(c.daemon)}</small>
<table><tr><th>Test</th><th>Outcome</th><th>Time</th></tr>${Object.entries(c.checks).map(([id,r])=>`<tr><td>${esc(id)}</td><td class="${esc(r.status)}">${esc(r.status)}</td><td>${secs(r.ms)} s</td></tr>`).join('')}</table></details>`).join('\n');
function contrast(p) {
  const rows=p.cells.map(name=>cells.find(c=>c.name===name));
  const relevant=checks.filter(t=>rows.some(c=>t.id in c.checks));
  return `<details><summary>${describe([p.a,p.b])}</summary><p>Background: ${describe(p.background)}. From left: neither, ${esc(p.a)}, ${esc(p.b)}, both.</p>
  <table><tr><th>Test</th><th>0</th><th>A</th><th>B</th><th>AB</th></tr>${relevant.map(t=>`<tr><td>${esc(t.id)}</td>${rows.map(c=>{const s=c.checks[t.id]?.status??'–';return `<td class="${esc(s)}">${esc(s)}</td>`;}).join('')}</tr>`).join('')}</table></details>`;
}
const pairViews=rank.comparable.map(([a,b])=>{
  const bg=new Set([a,b]);
  for(const id of bg)for(const dep of plan.items.find(i=>i.id===id).needs) bg.add(dep);
  bg.delete(a); bg.delete(b);
  return {a,b,background:[...bg],cells:[[],[a],[b],[a,b]].map(extras=>[...bg,...extras].sort().join('+')||'base')};
});
const report=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pulse | Build comparison</title>
<style>*{box-sizing:border-box}body{background:#10151b;color:#edf3fa;max-width:780px;margin:0 auto;padding:16px;font:16px/1.5 system-ui;overflow-wrap:anywhere}b,.pass{color:#81e3b7}h1,h2{line-height:1.14}h2{margin-top:32px}p,small,span{color:#b4c1ce}small{font-family:monospace}details{border-bottom:1px solid #34404c;padding:10px 0}summary{cursor:pointer}summary span{float:right}table{width:100%;text-align:left;font-size:14px;margin:10px 0}td,th{padding:6px 3px}tr:nth-child(odd){background:#18232e}.red,.unknown,.fail{color:#ffc38b}a{color:#a4ceff}</style>
<b>PULSE / COMBINATIONS</b><h1>${title}</h1><h2>${rank.winner?.selected.length??0} of ${plan.items.length} changes</h2>
${describe(rank.winner?.selected??[])}<p>Maximise the number of confirmed improvements without losing a named check. A tie goes to the first name in alphabetical order. A selected build still needs hosted CI. This ranks tested behaviour, not general speed or preference.</p>
<small>Client ${esc(rank.winner?.client)} · Daemon ${esc(rank.winner?.daemon)}<br>Tree ${esc(rank.winner?.tree)}</small>
${review?'<p>'+esc(review.reason)+'</p>':''}
<h2>What happened together?</h2><p>${rank.interactions.length} losses · ${rank.unknown.length} inconclusive · ${rank.comparable.length} compatible · ${rank.dependent.length} prerequisite relationships</p>
<p>Red means the reported assertion fired. Fail means a different assertion failed. Unknown includes timeouts. A dash means that test did not run in that combination. Only the shared checks ran on all four builds.</p>
${rank.interactions.length?'<h3>Lost checks</h3>'+rank.interactions.map(contrast).join(''):''}
${rank.unknown.length?'<h3>Unresolved</h3>'+rank.unknown.map(contrast).join(''):''}
${rank.dependent.map(([a,b])=>`<p>${esc(b)} needs ${esc(a)} for this test.</p>`).join('')}
<details><summary>Compatible pairs (${rank.comparable.length})</summary>${pairViews.map(contrast).join('')}</details>
<h2>Time on GitHub</h2>
<p>${elapsed} s elapsed on ${jobs.length} workers. ${secs(hosted.workerMs)} s for the combinations if run in sequence. Longest worker: ${secs(Math.max(...jobs))} s including setup. At this measured work rate, ${Math.ceil(hosted.workerMs/300000)} workers would be the minimum to fit the same work into five minutes, even with perfect scheduling and no setup.</p>
<p>${cells.length} combinations · ${verdicts.length} checks · ${count('pass')} passed · ${count('red')} reported failures · ${count('fail')} other failures · ${count('unknown')} unknown</p>
<h2>The checks</h2>${checks.map(t=>`<details><summary>${esc(t.id)}</summary>${esc(t.suite)}<br>${esc(t.red??'Shared guard')}<br><small>Test blob ${esc(t.probe)}${t.after?'<br>Fix '+esc(t.after):''}</small></details>`).join('')}
<h2>Every measured combination</h2>${table}<p>Run: ${esc(workers.url)}</p><small>${esc(rank.experiment)}</small></html>`;
writeFileSync(dest,report,{flag:'wx'});
