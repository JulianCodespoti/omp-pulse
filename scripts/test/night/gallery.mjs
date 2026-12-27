#!/usr/bin/env node
// Standalone, local-only paired replay. No links to a daemon or runtime assets.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
const [file,...sources]=process.argv.slice(2);
const labels=process.env.PULSE_REPLAY_LABELS?.split(',') ?? ['Yesterday','Selected build','Control','A only','B only','A + B','Previous live'];
const recordings=sources.map(f=>JSON.parse(readFileSync(f)));
const [first,last]=recordings;
assert(last && first.shots.length>1);
for (const row of recordings) {
  assert.equal(row.fingerprint,first.fingerprint,'different sessions or steps');
  assert.equal(row.browser,first.browser,'different browsers');
  assert.deepEqual(row.viewport,first.viewport);
  assert.deepEqual(row.shots.map(s=>s.label),first.shots.map(s=>s.label));
  assert(row.shots.every(s=>s.samples.length && s.samples.every(Number.isFinite) && s.png.startsWith('iVBOR')));
}
const data=JSON.stringify(recordings).replaceAll('<','\\u003c');
writeFileSync(file,`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pulse | Same conversation</title><style>
*{box-sizing:border-box}body{font:15px/1.45 system-ui;background:#10151b;color:#edf3fa;margin:auto;max-width:850px;padding:16px}header,nav,.line{display:flex;align-items:center;justify-content:space-between;gap:8px}b{color:#81e3b7;letter-spacing:.12em}small,p{color:#b4c1ce}h1{font-size:clamp(21px,4vw,30px);margin:.3em 0}main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}button,select{max-width:100%;padding:10px 12px;border:1px solid #3c4c5e;background:#1b2531;color:inherit;border-radius:9px;font:inherit;cursor:pointer}button:disabled{opacity:.3}input{width:100%;accent-color:#81e3b7;margin:12px 0 18px}img{width:100%;height:auto;border:1px solid #445061;border-radius:9px;display:block}section{min-width:0}strong,small{display:block;overflow-wrap:anywhere}strong{margin:6px 0;font-size:14px}small{font:12px/1.6 ui-monospace,monospace}svg{width:100%;height:40px;background:#182330;border-radius:6px;margin-top:6px}summary{cursor:pointer}nav{position:sticky;top:0;padding:8px 0;background:#10151b}select{width:100%}@media(max-width:540px){body{padding:9px;font-size:13px}main{gap:6px}button,select{padding:9px 6px}strong{min-height:40px;font-size:12px}}</style>
<header><b>PULSE / REPLAY</b><small>${Number(first.viewport.width)} x ${Number(first.viewport.height)} CSS px</small></header><h1>Same conversation, different build</h1>
<nav><button id="prev" aria-label="Previous step">Back</button><span aria-live="polite" id="title"></span><button id="next">Next</button><button id="play">Play</button></nav>
<input id="step" type="range" min="0" value="4" aria-label="Replay step"><main></main>
<p>Each point shows a painted frame. Above the line means the end was below the viewport. Below the line means a gap. The screenshot is the last view at each step, not necessarily the worst frame. Tap to enlarge.</p>
<details><summary>How to read this comparison</summary><p>One scripted delivery chat in two isolated Pulse daemons. Identical transcript, socket events, viewport and gestures. Frames sampled with IntersectionObserver. Each plot covers -120 to +120 px. The editor height should affect padding, not the text inside the chat.</p><small id="tape"></small></details>
<script>const rows=${data};const get=id=>document.getElementById(id),step=get('step');step.max=rows[0].shots.length-1;
const labels=${JSON.stringify(labels).replaceAll('<','\\u003c')};const columns=[0,1].map(i=>{
 const panel=document.createElement('section');document.querySelector('main').append(panel);
 panel.innerHTML='<select aria-label="Build '+(i+1)+'"></select><strong></strong><img alt="Replay view" width="822" height="1680"><svg viewBox="0 0 320 80" preserveAspectRatio="none"><path d="M0 40 H320" stroke="#8291a4"/><polyline fill="none" stroke-width="3"/></svg><small></small>';
 const sel=panel.querySelector('select');rows.forEach((r,j)=>sel.add(new Option((labels[j]||'Build '+(j+1))+' / '+r.commit.slice(0,8),j)));sel.value=i;sel.onchange=draw;
 const img=panel.querySelector('img');img.onclick=()=>{const d=document.createElement('dialog'); const x=img.cloneNode();d.style='padding:0;border:0;max-width:96vw';x.style='height:90vh;object-fit:contain;width:auto;max-width:95vw';d.append(x);document.body.append(d);d.onclick=()=>d.close();d.onclose=()=>d.remove();d.showModal()};return {panel,sel,img};});
function draw(){const n=+step.value;get('title').textContent=(n+1)+' / '+rows[0].shots.length+'   '+rows[0].shots[n].label; get('prev').disabled=!n;get('next').disabled=n==+step.max;
for(const {panel,sel,img} of columns){const r=rows[+sel.value], s=r.shots[n];img.src='data:image/png;base64,'+s.png;
const worst=s.samples.reduce((a,b)=>Math.abs(a)>Math.abs(b)?a:b);const label=panel.querySelector('strong');label.textContent=n<2?'Reference frame':Math.abs(worst)<=2?'Within 2 px':Math.abs(worst)+' px '+(worst>0?'covered':'gap');label.style.color=n<2?'inherit':Math.abs(worst)<=2?'#81e3b7':'#ffc38b';
const plot=panel.querySelector('polyline');plot.setAttribute('points',s.samples.map((x,j)=>320*j/Math.max(1,s.samples.length-1)+','+(40-x/3)).join(' '));plot.setAttribute('stroke',Math.abs(worst)>2?'#ffc38b':'#81e3b7');
panel.querySelector('small').innerText='End offset '+s.samples.at(-1)+' px · '+s.samples.length+' frames\\nPadding '+s.padding+' px · Text inherits '+(s.inherited||'none')+'\\nClient '+r.client+'\\nDaemon '+r.daemon+'\\n'+r.commit;}}
get('tape').textContent=rows[0].browser+' / Scenario SHA-256 '+rows[0].fingerprint;
let timer;function stop(){clearInterval(timer);timer=null;get('play').textContent='Play'}function move(d){step.value=+step.value+d;draw()}
get('prev').onclick=()=>{stop();move(-1)};get('next').onclick=()=>{stop();move(1)};step.oninput=()=>{stop();draw()};get('play').onclick=()=>{if(timer)return stop();if(+step.value===+step.max)step.value=0;draw();get('play').textContent='Pause';timer=setInterval(()=>{move(1);if(+step.value===+step.max)stop()},1800)};draw();</script></html>`,{flag:'wx'});
