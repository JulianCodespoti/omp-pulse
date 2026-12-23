#!/usr/bin/env node
// Proof that the transcript renders every kind of content omp can emit.
//
// `partsFromContent` is a switch with a `default: break`, and
// `entryToUiMessage` gates on `role !== "user" && role !== "assistant"`. Both
// drop anything they do not recognise SILENTLY — no placeholder, no gap, no
// console warning. Three shapes were being thrown away:
//
//   * `anthropicServerTool` — Anthropic's native server-side tools. A turn that
//     searched the web rendered as the answer alone, so it looked like the
//     model simply knew.
//   * image blocks inside a `tool_result` — reading a screenshot produced a
//     base64 JSON blob in the output pane and no picture.
//   * `bashExecution` / `pythonExecution` turns — dropped whole, so background
//     job output and broker-injected async results never appeared at all.
//
// Everything here is a fixture: no model calls, no cost.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { mkdirSync, writeFileSync, utimesSync } from "fs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";
const { OMP_PULSE_TEST_BASE:BASE, OMP_PULSE_TEST_TOKEN:TOKEN, OMP_PULSE_TEST_SESSIONS:S } = process.env;
const SESSIONS = S;
if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const CWD="/tmp/omp-ct-cwd"; mkdirSync(CWD,{recursive:true});
const dir=`${S}/-tmp-transcript-content`; mkdirSync(dir,{recursive:true});
const sp=`${dir}/2026-08-21T16-00-00-000Z_019ff400-0000-7000-0000-000000180cae.jsonl`;
const PNG="iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR42mNgYPhPIhrVMKph2GoAAJLb/wHQPqPSAAAAAElFTkSuQmCC";
const es=[
 {id:"e-s",type:"session",cwd:CWD,title:"Content types"},
 {id:"e-u-0",type:"message",timestamp:"2026-08-21T16:00:00.000Z",message:{id:"m0",role:"user",content:[{type:"text",text:"MARKER_USER_TURN"}]}},
 // F1: Anthropic native server tool (web search) blocks
 {id:"e-a-0",type:"message",timestamp:"2026-08-21T16:00:01.000Z",message:{id:"m1",role:"assistant",content:[
   {type:"anthropicServerTool",block:{type:"server_tool_use",id:"srv1",name:"web_search",input:{query:"MARKER_SEARCH_QUERY"}}},
   {type:"anthropicServerTool",block:{type:"web_search_tool_result",tool_use_id:"srv1",content:[{title:"MARKER_SEARCH_RESULT",url:"https://example.com"}]}},
   {type:"text",text:"MARKER_ANSWER_AFTER_SEARCH"}]}},
 // F3: tool call whose RESULT carries an image
 {id:"e-a-1",type:"message",timestamp:"2026-08-21T16:00:02.000Z",message:{id:"m2",role:"assistant",content:[
   {type:"toolCall",id:"call1",name:"read",arguments:{path:"/tmp/shot.png"}}]}},
 {id:"e-tr-1",type:"message",timestamp:"2026-08-21T16:00:03.000Z",message:{id:"m3",role:"toolResult",toolCallId:"call1",toolName:"read",content:[{type:"image",data:PNG,mimeType:"image/png"}]}},
 // F4: bashExecution role, as omp persists it (session/messages.ts
 // BashExecutionMessage): command, output, exitCode, cancelled, truncated and
 // no `content`. A `content` array here was a shape omp never writes.
 {id:"e-be-0",type:"message",timestamp:"2026-08-21T16:00:04.000Z",message:{id:"m4",role:"bashExecution",command:"echo MARKER_BASH_COMMAND",output:"MARKER_BASH_EXECUTION\n",exitCode:0,cancelled:false,truncated:false,timestamp:Date.parse("2026-08-21T16:00:04.000Z")}},
];
// The agent below opens this file while it is on screen: one in an older format it would write again.
writeFileSync(sp,currentFormat(es).map(e=>JSON.stringify(e)).join("\n")+"\n");
const w=new Date(Date.now()-60000); utimesSync(sp,w,w);
const H={Authorization:`Bearer ${TOKEN}`,"content-type":"application/json"};
await fetch(`${BASE}/api/open`,{method:"POST",headers:H,body:JSON.stringify({sessionPath:sp})});
const webApp=await startWebApp({base:BASE });
try{
 const b=await launchBrowser({ protocolTimeout: 20000 });
 const p=await b.newPage(); await p.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
 await openPairedPage(p, webApp.url, TOKEN, {waitUntil:"domcontentloaded"});
 await showSessionsList(p);
 await p.waitForSelector("[data-testid='session-row']",{timeout:20000});
 await p.evaluate(()=>{const r=document.querySelector("[data-testid='session-row']"); if(r instanceof HTMLElement) r.click();});
 // Settled work is folded ("1 step"): open each group, then each row in it.
 const markers=["MARKER_USER_TURN","MARKER_SEARCH_QUERY","MARKER_SEARCH_RESULT","MARKER_ANSWER_AFTER_SEARCH","MARKER_BASH_COMMAND","MARKER_BASH_EXECUTION"];
 await until("everything in the chat", ()=>p.evaluate((markers)=>{
   document.querySelectorAll("[data-testid='turn-work-title'][aria-expanded='false'],[data-testid='tool-row'][aria-expanded='false']").forEach(b=>b.click());
   const t=document.body.textContent||"";
   return markers.every(m=>t.includes(m)) && document.querySelector("img")!==null;
 },markers),{timeout:15000,every:50}).catch(()=>undefined); // What is missing, the checks name.
 await atRest(p);

 const r=await p.evaluate(()=>{const t=document.body.textContent||"";
  return {
   imgs:document.querySelectorAll("img").length,
   user:t.includes("MARKER_USER_TURN"),
   searchQuery:t.includes("MARKER_SEARCH_QUERY"),
   searchResult:t.includes("MARKER_SEARCH_RESULT"),
   answer:t.includes("MARKER_ANSWER_AFTER_SEARCH"),
   bashExec:t.includes("MARKER_BASH_COMMAND")&&t.includes("MARKER_BASH_EXECUTION"),
   rawImageJson:/"type":\s*"image"/.test(t)||t.includes("iVBORw0KGgo"),
  };});

 check("the user turn renders", r.user);
 check("the assistant's answer renders", r.answer);
 check("a native server-tool call is shown, not silently dropped", r.searchQuery && r.searchResult, JSON.stringify(r));
 check("an image returned by a tool is displayed", r.imgs >= 1, `img elements: ${r.imgs}`);
 check("a tool image is not dumped as base64 JSON", r.rawImageJson === false);
 check("a bashExecution turn appears in the transcript", r.bashExec);
 await b.close();
} finally { webApp.stop(); }

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
process.exit(failures);
