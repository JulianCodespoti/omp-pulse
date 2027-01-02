import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const react = `import {createElement as h} from ${JSON.stringify(require.resolve("react"))};`;

const runCode = await bundleDomFixture(`
  import { createElement, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { WorkFold } from ${JSON.stringify(resolve(root, "web/src/app/parts/WorkFold.tsx"))};
  import { resetStretchStates } from ${JSON.stringify(resolve(root, "web/src/app/parts/work-fold.ts"))};
  import { groupRunSteps } from ${JSON.stringify(resolve(root, "web/src/app/parts/run-summary.ts"))};
  window.fixture = { act, resetStretchStates, groupRunSteps, mount: (props) => {
    const r = createRoot(document.getElementById('root'));
    const render = (next) => r.render(createElement(WorkFold, { live: !!next.toolsLive, ...next, onOtherQuestion() {} }));
    render(props); return { render, unmount: () => r.unmount() };
  } };
`, [{ name: "presentation-boundaries", resolveId(id, importer) {
  if (importer?.endsWith("/WorkFold.tsx") && ["./ImagePart", "./QuickReplies"].includes(id)) return "\0" + id.slice(2);
  return null;
}, load(id) {
  if (id === "\0ImagePart") return react + `export const ImagePart = () => null;`;
  if (id === "\0QuickReplies") return react + `export const QuickReplies = () => null;`;
  return null;
} }]);

const chatCode = await bundleDomFixture(`
  import {createElement as h, act} from ${JSON.stringify(require.resolve("react"))};
  import {createRoot} from ${JSON.stringify(require.resolve("react-dom/client"))};
  import {ChatScreen} from ${JSON.stringify(resolve(root, "web/src/app/ChatScreen.tsx"))};
  import {resetStretchStates} from ${JSON.stringify(resolve(root, "web/src/app/parts/work-fold.ts"))};
  import {setAppearance} from ${JSON.stringify(resolve(root, "web/src/platform/appearance.ts"))};
  import {tellChat} from ${JSON.stringify(resolve(root, 'web/test/support/transcript.mjs'))};
  import {entryToUiMessage} from ${JSON.stringify(resolve(root, "web/src/domain/messages.ts"))};
  import {createOmpStore} from ${JSON.stringify(resolve(root, "web/src/runtime/omp-store.ts"))};
  import {DaemonApi} from ${JSON.stringify(resolve(root, "web/src/runtime/rpc-client.ts"))};
  DaemonApi.prototype.rpc = async () => ({});
  DaemonApi.prototype.getChangesSummary = async () => ({ notRepo: true, files: [], totals: { files: 0, additions: 0, deletions: 0 } });
  // The header looks for dev servers half a second after a chat opens, and a slow machine gets that far.
  DaemonApi.prototype.previewServers = async () => [];
  const store = createOmpStore();
  store.setState({sessionPath:'/synthetic/run', connection:'open'});
const emptyInbox={phase:'ready',daemonId:null,items:[],pending:new Map(),canMutate:false};
  const controller = {noteUserActivity(){},notificationInbox:{subscribe:()=>()=>{},getSnapshot:()=>emptyInbox,view:()=>({visible:[],unread:0}),start(){},stop(){},invalidate(){},noteTap(){}},getReceiptScope:()=>"", getStore:()=>store, loadCommands:async()=>[],
    setAtBottom(){},setViewportMetrics(read){window.fixture.metrics=read}, loadSessions:async()=>{}, peekSessionState:async()=>({}), prewarm(){}};
  window.fixture = {act, setAppearance, store, tellChat, entryToUiMessage, resetStretchStates, mount(){const r=createRoot(document.getElementById('root'));r.render(h(ChatScreen,{controller,onBack(){}}));return r;}};
`, [{name:"test-import-meta",options(options){return {...options,transform:{...options.transform,define:{...options.transform?.define,"import.meta":"{}"}}}}}]);

let nextCall = 0;
const tool = (name = "read", state = "ok", extras = {}) => ({ kind: "tool", callId: `c${nextCall++}`, name, args: { path: `src/${nextCall}.rs` }, state, ...extras });
const thought = text => ({ kind: "thinking", text });
const hidden = () => ({ kind: "thinking", text: "", redacted: true });
const assistant = (id, parts) => ({ id, role: "assistant", text: "", parts });
const long = n => `Thought ${n}: ${"weighing the next step ".repeat(20)}end ${n}.`;

async function mountRun(t, props) {
  const dom = createDomFixture(runCode), w = dom.window, { act } = w.fixture;
  w.fixture.resetStretchStates();
  let mounted;
  await act(async () => { mounted = w.fixture.mount(props); });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const all = (sel, scope = w.document) => [...scope.querySelectorAll(sel)];
  const q = id => w.document.querySelector(`[data-testid="${id}"]`);
  return {
    w, act, all, q,
    steps: () => all('[data-testid="work-step"], [data-testid="thought"]', q("work-steps") ?? w.document),
    click: el => act(async () => { el.click(); await Promise.resolve(); }),
    render: next => act(async () => mounted.render(next)),
  };
}

test("groupRunSteps opens a step at each thought and keeps leading calls as their own step", async t => {
  const f = await mountRun(t, { toolsLive: false, messages: [] });
  const a = tool(), b = tool(), c = tool(), d = tool(), first = thought("one"), second = thought("two"), secret = hidden();
  const steps = f.w.fixture.groupRunSteps([
    assistant("m1", [a, first, b]),
    assistant("m2", [c]),
    assistant("m3", [second, { kind: "image", src: "/x", mimeType: "image/png" }, secret, d]),
  ]);
  assert.equal(steps.length, 4);
  const tools = step => Array.from(step.tools, x => x.part);
  assert.equal(steps[0].thought === null, true);
  assert.equal(tools(steps[0]).length, 1);
  assert.equal(tools(steps[0])[0], a);
  assert.equal(steps[1].thought, first, "parts pass through by identity");
  assert.equal(tools(steps[1]).length, 2);
  assert.equal(tools(steps[1])[0], b);
  assert.equal(tools(steps[1])[1], c);
  assert.deepEqual(Array.from(steps[1].tools, x => x.messageId), ["m1", "m2"]);
  assert.equal(steps[2].thought, second);
  assert.equal(steps[2].tools.length, 0);
  assert.equal(steps[3].thought, secret);
  assert.equal(tools(steps[3]).length, 1);
  assert.equal(tools(steps[3])[0], d);
  assert.equal(f.w.fixture.groupRunSteps([assistant("m1", [])]).length, 0);
});

test("a thought is timed only from the end of the call before it to the start of the call it led to", async t => {
  const f = await mountRun(t, { toolsLive: false, messages: [] });
  const steps = f.w.fixture.groupRunSteps([
    assistant("m1", [thought("first"), tool("read", "ok", { startedAt: 1_000, endedAt: 2_000 })]),
    assistant("m2", [thought("second"), tool("read", "ok", { startedAt: 14_000, endedAt: 15_000 })]),
    assistant("m3", [thought("third"), tool("read", "ok", { startedAt: 15_000 })]),
    assistant("m4", [thought("fourth"), tool("bash", "ok"), tool("read", "ok", { startedAt: 40_000 })]),
  ]);
  assert.deepEqual(Array.from(steps, step => step.thoughtMs ?? null), [null, 12_000, null, null]);
});

test("live and settled runs keep strict chronological order: thought above the calls it issued", async t => {
  const messages = [assistant("m1", [thought(long(1)), tool("read", "running"), tool("bash", "running")])];
  const order = (f) => f.all('[data-testid="tool-row"], [data-testid="thought"]', f.q("work-steps")).map((el) => el.dataset.testid === "tool-row" ? "tool" : "thought");
  const live = await mountRun(t, { toolsLive: true, liveMessageId: "m1", messages });
  assert.deepEqual(order(live), ["thought", "tool", "tool"], "incoming tool calls append below their thought");
  const settled = await mountRun(t, { toolsLive: false, messages });
  await settled.click(settled.q("turn-work-title"));
  assert.deepEqual(order(settled), ["thought", "tool", "tool"], "a settled run keeps the same order without jumping");
});

test("manual thought expansion survives new steps streaming in while live, and latest live thought stays unobstructed", async t => {
  const messages = [1, 2].map(n => assistant(`m${n}`, [thought(long(n)), tool()]));
  const f = await mountRun(t, { toolsLive: true, messages });
  // Earlier thought (1) folded to a toggle, while latest live thought (2) stays unobstructed in full.
  assert.deepEqual(f.all('[data-testid="thought-text"]').map(node => node.textContent), [long(2)]);
  await f.click(f.all('[data-testid="thought-toggle"]')[0]);
  assert.deepEqual(f.all('[data-testid="thought-text"]').map(node => node.textContent), [long(1), long(2)]);
  await f.render({ toolsLive: true, messages: [...messages, assistant("m3", [thought(long(3))])] });
  assert.deepEqual(f.all('[data-testid="thought-text"]').map(node => node.textContent), [long(1), long(3)], "manual expansion survives; latest streaming thought stays open in full");
});

test("before any words the live header shimmers Thinking, and hidden reasoning is one quiet label", async t => {
  const f = await mountRun(t, { toolsLive: true, liveMessageId: "m2", messages: [
    assistant("m1", [hidden(), tool()]),
    assistant("m2", [thought("")]),
  ] });
  assert.match(f.q("turn-work-title").textContent, /^Thinking…/);
  assert.equal(f.all('[data-testid="thought-toggle"]')[0].textContent, "Reasoning hidden");
  await f.render({ toolsLive: true, liveMessageId: "m2", messages: [
    assistant("m1", [hidden(), tool()]),
    assistant("m2", [thought("Checking the run grouping")]),
  ] });
  assert.equal(f.w.document.querySelector('[data-testid="thought"][data-live="true"]').textContent, "Checking the run grouping");
  await f.render({ toolsLive: true, liveMessageId: "m2", messages: [
    assistant("m1", [hidden(), tool()]),
    assistant("m2", [hidden()]),
  ] });
  assert.equal(f.all('[data-testid="thought-toggle"]').at(-1).textContent, "Reasoning hidden");
  assert.equal(f.q("turn-work").textContent.includes("Private reasoning"), false);
});

test("a finished run opens its thoughts inline, each with its measured time", async t => {
  const messages = [
    assistant("m1", [tool("read", "ok", { startedAt: 1_000, endedAt: 2_000 }), thought(long(1)), tool("read", "ok", { startedAt: 14_000, endedAt: 15_000 })]),
    assistant("m2", [hidden(), tool("read", "ok", { startedAt: 16_000 })]),
    assistant("m3", [thought("untimed"), tool()]),
  ];
  const f = await mountRun(t, { toolsLive: false, messages });
  assert.equal(f.q("work-steps") === null, true, "folded until tapped");
  await f.click(f.q("turn-work-title"));
  const labels = f.all('[data-testid="thought-toggle"]').map(el => el.textContent);
  // A thought row says what it was about (its first sentence) and keeps its measured time on the right.
  // A thought reads as its paragraphs, one line each on a rail, with its measured time on the right.
  assert.match(labels[0], /^Thought 1: weighing the next step.*12s$/);
  assert.deepEqual(labels.slice(1), ["Reasoning hidden", "untimed"]);
  await f.click(f.all('[data-testid="thought-toggle"]')[0]);
  assert.equal(f.q("thought-text").textContent, `${long(1)}12s`, "opened, the thought reads whole, its time beside it");
  assert.equal(f.all('[data-testid="thought-toggle"]')[1].disabled, true, "hidden reasoning has nothing to open");
});

test("a finished run collapses cleanly and opens every step inline on tap with nothing still running", async t => {
  const messages = [1, 2, 3, 4].map(n => assistant(`m${n}`, [thought(long(n)), tool(n === 4 ? "bash" : "read", n === 4 ? "running" : "ok")]));
  const f = await mountRun(t, { toolsLive: true, liveMessageId: "m4", messages });
  assert.equal(f.q("work-steps") !== null, true, "live run starts open inline");
  await f.render({ toolsLive: false, messages });
  assert.equal(f.q("turn-work").dataset.live === undefined, true);
  assert.equal(f.q("work-steps") === null, true, "settled run auto-collapses");
  const toggle = f.q("turn-work-title");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.match(toggle.textContent, /^Read 3 files.* · interrupted/);
  await f.click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(f.all('[data-testid="thought"]', f.q("work-steps")).length, 4);
  assert.equal(f.all('[data-testid="tool-row"][data-state="running"]', f.q("work-steps")).length, 0, "the turn is over: nothing is still running");
  await f.click(toggle);
  assert.equal(f.q("work-steps") === null, true, "a second tap folds the run");
});

async function mountChat(t) {
  const dom = createDomFixture(chatCode), w = dom.window, { act, store } = w.fixture;
  w.fixture.resetStretchStates();
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.getAnimations = () => [];
  const workspace = new Map([
    ["/api/tree", { ok: true, rows: [], total: 0 }],
    ["/api/agents", { agents: [] }],
    ["/api/agents/roster", { ok: true, agents: [], connectionId: "synthetic" }],
  ]);
  const denyFetch = w.fetch;
  w.fetch = (input, ...args) => {
    const url = new URL(input, w.location.href);
    const body = url.origin === w.location.origin && url.searchParams.get("session") === "/synthetic/run"
      && (args[0]?.method ?? "GET") === "GET" ? workspace.get(url.pathname) : undefined;
    return body ? Promise.resolve(Response.json(body)) : denyFetch(input, ...args);
  };
  let mounted;
  await act(async () => { mounted = w.fixture.mount(); });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const count = needle => w.document.body.textContent.split(needle).length - 1;
  return { w, store, ...w.fixture.tellChat(store), count, change: fn => act(async () => fn(store.getState())) };
}

const user = { id: "u1", role: "user", text: "Fix the build", parts: [{ kind: "text", text: "Fix the build" }] };
const LIVE = "LIVE-REASONING-MARKER weighing the grouping";

test("live reasoning streams once, inside the unified work fold that follows it", async t => {
  const f = await mountChat(t);
  await f.change(s => { s.setAgentWorking(true); f.read([user, assistant("m1", [thought("Earlier thought"), tool()])]); });
  await f.change(() => f.write(assistant("live:r2", [thought("LIVE-REASONING-MARKER")])));
  await f.change(() => f.write(assistant("live:r2", [thought(LIVE)])));
  assert.equal(f.count(LIVE), 1);
  const folds = f.w.document.querySelectorAll('[data-testid="turn-work"]');
  assert.equal(folds.length, 1, "the live step joins the run instead of opening a second one");
  assert.equal(folds[0].dataset.live, "true");
  assert.equal(folds[0].querySelector('[data-testid="thought"][data-live="true"]').textContent, LIVE);
  await f.change(() => f.finish());
  assert.equal(f.w.document.querySelectorAll('[data-testid="turn-work"]').length, 1);
});

test("a first live step with no run before it opens the fold by itself", async t => {
  const f = await mountChat(t);
  await f.change(() => f.read([user]));
  await f.change(() => f.write(assistant("live:r1", [thought(LIVE)])));
  assert.equal(f.count(LIVE), 1);
  const fold = f.w.document.querySelector('[data-testid="turn-work"]');
  assert.equal(fold.dataset.live, "true");
  assert.equal(fold.querySelector('[data-testid="thought"][data-live="true"]').textContent, LIVE);
});

test("a streamed thought stays readable while a tool runs, and commits without duplicating", async t => {
  const f = await mountChat(t);
  const read = tool("read", "running");
  await f.change(s => { f.read([user]); s.setAgentWorking(true); });
  await f.change(() => f.write(assistant("live:first", [thought("First words")])));
  assert.equal(f.w.document.querySelector('[data-testid="thought-text"]').textContent, "First words");
  await f.change(() => f.write(assistant("live:first", [thought(long(1))])));
  assert.equal(f.w.document.querySelector('[data-testid="thought-text"]').textContent, long(1), "the thought grows in place");
  await f.change(() => f.write(assistant("live:first", [thought(long(1)), read])));
  // Main chat keeps the quiet 3-line thought preview visible while the tool runs; full tool row lives inside the Activity sheet.
  assert.equal(f.w.document.querySelector('[data-testid="thought-text"]').textContent, long(1));
  await f.change(() => f.finish());
  await f.change(() => f.write(assistant("live:next", [thought("New reasoning")])));
  assert.equal(f.w.document.querySelector('[data-testid="thought"][data-live="true"]').textContent, "New reasoning");
  assert.equal(f.count("New reasoning"), 1);
});

test("thinking followed by prose is a folded row, and redacted reasoning never shows its words", async t => {
  const f = await mountChat(t);
  await f.change(() => f.read([user]));
  const parts = [thought("Earlier reasoning"), thought("Latest reasoning"), { kind: "text", text: "Answer starts" }];
  await f.change(() => f.write({ ...assistant("mixed", parts), text: "Answer starts" }));
  const visibleThoughts = () => Array.from(f.w.document.querySelectorAll('[data-testid="thought-text"]'), node => node.textContent);
  assert.deepEqual(visibleThoughts(), []);
  await f.change(() => f.finish());
  assert.deepEqual(visibleThoughts(), [], "the same policy applies after commit");
  await f.change(() => f.read([user, assistant("redacted", [{ kind: "thinking", text: "MUST NOT DISPLAY", redacted: true }])]));
  assert.deepEqual(visibleThoughts(), []);
  assert.equal(f.count("MUST NOT DISPLAY"), 0);
});

test("a settling turn's footer joins the finished reply without remounting it", async t => {
  const f = await mountChat(t);
  const reply = { ...assistant("a1", [{ kind: "text", text: "All done." }]), text: "All done." };
  await f.change(s => { s.setAgentWorking(true); f.read([user, reply]); });
  const row = () => [...f.w.document.querySelectorAll('[data-testid="chat-message"]')].find(el => el.textContent.includes("All done."));
  const before = row();
  assert.ok(before);
  assert.equal(f.w.document.querySelector('[data-testid="turn-footer"][data-state="done"]'), null, "no settled footer while the turn is live");
  await f.change(s => s.setAgentWorking(false));
  assert.ok(f.w.document.querySelector('[data-testid="turn-footer"][data-state="done"]'), "the settled footer appears");
  assert.equal(row(), before, "the same DOM node: no remount, no reparse, no one-frame height jump");
});

const narrated = (text, parts = []) => ({
  ...assistant('live:r', [{kind:'text', text}, ...parts]), text, responseKey:'response:r',
});
const savedReply = live => ({...live, id:'canonical', sourceEntryId:'canonical'});
for (const first of ['stream', 'file']) test(`one prose node through ${first}-first commit and history`, async t => {
  const f = await mountChat(t);
  const live = narrated('Amber checks'), final = narrated('Amber checks are green.');
  const one = () => {
    const nodes = f.w.document.querySelectorAll('[data-testid="reply-text"]');
    const rows = [...nodes].filter(n=>n.textContent.includes('Amber'));
    assert.equal(rows.length, 1);
    return rows[0];
  };
  await f.change(s=>{f.read([user]); s.setAgentWorking(true); f.write(live);});
  const node = one();
  if (first === 'file') {
    await f.change(() => f.save([savedReply(final)]));
    assert.equal(one().textContent,final.text);
    assert.equal(one() === node,true,'the saved line takes the place of the reply being written');
  }
  await f.change(() => f.finish(final));
  assert.equal(one().textContent,final.text);
  assert.equal(one() === node,true,'committing a response cannot remount its text');
  await f.change(() => f.save([savedReply(final)]));
  await f.change(s=>s.setAgentWorking(false));
  assert.equal(one() === node,true,'the durable id must take over in place');
});

test('a call with live progress and a saved echo has one header and keeps its progress',async t=>{
  const f=await mountChat(t);
  const call=tool('read','running');
  await f.change(s=>{f.read([user]);s.setAgentWorking(true);f.write(narrated('Checking',[{...call,output:'almost done'}]));});
  await f.change(() => f.save([savedReply(narrated('Checking',[call]))]));
  const titles=()=>f.w.document.querySelectorAll('[data-testid="turn-work-title"]');
  assert.equal(titles().length,1);
  await f.change(() => f.finish());
  assert.ok(f.store.getState().messages.at(-1).parts.some(p=>p.output==='almost done'));
});

for (const closed of [true,false]) test(`a thought that streamed before prose keeps its place (closed=${closed})`,async t=>{
  const f=await mountChat(t);
  const lead=thought(LIVE);
  const row=parts=>({...assistant('live:thought',parts),text:parts.find(p=>p.kind==='text')?.text??'',responseKey:'response:thought'});
  await f.change(s=>{f.read([user]);s.setAgentWorking(true);f.write(row([lead]));});
  const title=()=>f.w.document.querySelector('[data-testid="turn-work-title"]');
  if(closed)await f.change(()=>title().click());
  const say={kind:'text',text:'Reading report.'};
  const check=()=>{
    assert.equal(f.count(LIVE),closed?0:1);
    const text=[...f.w.document.querySelectorAll('[data-testid="reply-text"]')].find(n=>n.textContent.includes(say.text));
    assert.ok(title().compareDocumentPosition(text)&4,'the thought belongs above its sentence');
  };
  await f.change(() => f.write(row([lead,say])));check();
  await f.change(() => f.write(row([lead,say,tool('bash','running')])));check();
  await f.change(() => f.finish());check();
  await f.change(s=>s.setAgentWorking(false));check();
});

test('a thought keeps the same fold element when the first sentence arrives',async t=>{
  const f=await mountChat(t);
  const before=assistant('live:pinned',[thought(LIVE)]);
  const after={...before,text:'I will read it.',parts:[...before.parts,{kind:'text',text:'I will read it.'}]};
  const fold=()=>f.w.document.querySelector('[data-testid="turn-work"]');
  await f.change(s=>{f.read([user]);s.setAgentWorking(true);f.write(before)});
  const first=fold();assert.ok(first);
  await f.change(() => f.write(after));
  assert.equal(fold()===first,true);
});

for (const idleFirst of [true,false]) test(`late provider ID gets a single slot through the file race (idle first: ${idleFirst})`,async t=>{
  const f=await mountChat(t);
  const raw={role:'assistant',api:'anthropic-messages',provider:'fixture',model:'sample',timestamp:2222,content:[{type:'text',text:'Amber'}]};
  const final={...raw,responseId:'known'};
  const row=(message,id)=>f.w.fixture.entryToUiMessage({type:'message',id,message},0);
  const live=message=>{const r=row(message,undefined);return {...r,id:'live:reply',sourceEntryId:undefined}};
  await f.change(s=>{f.read([user]);f.write(live(raw))});
  const visible=()=>[...f.w.document.querySelectorAll('[data-testid="reply-text"]')].filter(n=>n.textContent.includes('Amber'));
  const first=visible()[0];assert.ok(first);
  if(idleFirst)await f.change(() => f.finish());
  await f.change(() => f.save([row(final,'saved')]));
  assert.ok(f.store.getState().messages.some(m=>m.id==='saved'),'file must enter history immediately');
  assert.equal(visible().length,1,'do not paint two copies while the final is in flight');
  await f.change(s=>{f.write(live(final));f.finish(live(final))});
  assert.equal(visible().length,1);
  assert.equal(visible()[0]===first,true);
  await f.change(() => f.save([row({...final,responseId:'different'},'different')]));
  assert.equal(visible().length,2,'a second durable response with identical prose stays visible');
});

test('a reply omp never saved leaves once the file has gone past it',async t=>{
  const f=await mountChat(t);
  const raw={role:'assistant',api:'anthropic-messages',provider:'fixture',model:'sample',timestamp:2222,content:[{type:'text',text:'Amber'}]};
  const row=(message,id)=>f.w.fixture.entryToUiMessage({type:'message',id,message},0);
  await f.change(() => {f.read([user]);f.write({...row(raw),id:'live:reply',sourceEntryId:undefined});f.finish();});
  assert.equal(f.count('Amber'),1);
  await f.change(() => f.save([row({...raw,timestamp:3333,responseId:'later',content:[{type:'text',text:'Cobalt'}]},'saved')]));
  assert.equal(f.count('Cobalt'),1,'the reply the file holds is on screen');
  assert.equal(f.count('Amber'),0,'and the dropped one is not left below it');
});

test('an inline running command stays behind its header when the result arrives',async t=>{
  const f=await mountChat(t);
  const call=tool('read','running');
  const head=()=>f.w.document.querySelector('[data-testid="turn-work-title"]');
  await f.change(s=>{f.read([user]);s.setAgentWorking(true);f.write(narrated('Checking.',[call]))});
  assert.equal(head().getAttribute('aria-expanded'),'false');
  await f.change(() => f.write(narrated('Checking.',[{...call,state:'ok',output:'done'}])));
  assert.equal(head().getAttribute('aria-expanded'),'false');
  await f.change(()=>head().click());
  await f.change(s=>{f.finish();s.setAgentWorking(false)});
  assert.equal(head().getAttribute('aria-expanded'),'true','the reader can keep inspecting the result');
});

test('the steps behind a line are on the screen where the line is, and so are not let go of', async t => {
  const f = await mountChat(t);
  const steps = Array.from({ length: 12 }, (_, n) => ({ id: `s${n}`, role: 'assistant', text: `Step ${n}.`, parts: [{ kind: 'text', text: `Step ${n}.` }] }));
  await f.change(() => f.read([user, ...steps]));
  const line = f.w.document.querySelector('[data-testid="folded-steps"]');
  const hidden = steps.filter((step) => f.count(step.text) === 0).map((step) => step.id);
  assert.ok(hidden.length > 1);
  // jsdom lays nothing out: everything is a screen further down, but for the line.
  const scroller = f.w.document.querySelector('.chat-scroll');
  f.w.Element.prototype.getBoundingClientRect = function () {
    const [top, bottom] = this === scroller ? [0, 800] : this.contains(line) && !this.contains(scroller) && !this.querySelector('[data-entry-id]') ? [10, 38] : [900, 1000];
    return { top, bottom, left: 0, right: 390, width: 390, height: bottom - top, x: 0, y: top };
  };
  const { first, last } = f.w.fixture.metrics().onScreen();
  assert.deepEqual([first, last], [hidden.at(-1), hidden[0]]);
});

test('steps on the screen stay there when an older page brings the words they came after', async t => {
  const f = await mountChat(t);
  const work = (id, text) => ({ id, role: 'assistant', text, parts: [...(text ? [{ kind: 'text', text }] : []), tool()] });
  const shown = [work('run-a', ''), work('run-b', ''), work('said-9', 'Nine.'), work('said-10', 'Ten.'), work('said-11', 'Eleven.')];
  await f.change(() => f.read(shown, 40));
  const groups = () => [...f.w.document.querySelectorAll('.chat-scroll [data-testid="turn-work"]')];
  const before = groups();
  assert.equal(before.length, 4);
  // `said-8` made the first call of the run on the screen: it is behind the line now, with the older steps.
  await f.change(() => f.older([user, ...Array.from({ length: 8 }, (_, n) => work(`said-${n + 1}`, `Step ${n + 1}.`))]));
  assert.ok(f.w.document.querySelector('[data-testid="folded-steps"]'), 'the older steps are behind a line');
  assert.equal(f.count('Step 8.'), 0);
  assert.equal(groups().length, before.length, 'and the ones that were on the screen are still there');
});

test('an answer is on the screen and whole, whatever comes after it in its turn', async t => {
  const f = await mountChat(t);
  await f.change(() => f.w.fixture.setAppearance({ longReplies: 'preview' }));
  const words = name => `${name} begins. ${'It is long enough to be cut off. '.repeat(60)}${name} ends.`;
  const said = (id, text, stopReason = 'toolUse') => ({ id, role: 'assistant', text, stopReason, parts: [{ kind: 'text', text }, ...(stopReason === 'toolUse' ? [tool()] : [])] });
  const steps = (name, count) => Array.from({ length: count }, (_, n) => said(`${name}${n}`, `${name} ${n}.`));
  const notes = (name, count) => Array.from({ length: count }, (_, n) => ({ id: `${name}${n}`, role: 'assistant', customType: 'plain-english', text: `Note ${n}\nfor the owner.`, parts: [{ kind: 'text', text: `Note ${n}\nfor the owner.` }] }));
  const turn = [user, ...steps('Look', 8), said('first', words('First'), 'stop'), ...steps('Mend', 8), said('last', words('Last'), 'stop')];
  const whole = name => {
    const body = [...f.w.document.querySelectorAll('.chat-scroll [data-testid="reply-text"]')].find(one => one.textContent.includes(`${name} begins.`));
    assert.ok(body, `${name} is drawn`);
    assert.ok(body.textContent.includes(`${name} ends.`));
    assert.equal(body.querySelector('[data-testid="reply-expand"]'), null, `${name} is not cut off`);
  };
  await f.change(() => f.read(turn));
  whole('First'); whole('Last');
  await f.change(() => f.read([...turn, ...notes('note', 5)]));
  whole('First'); whole('Last');
  assert.ok(f.w.document.querySelector('[data-testid="folded-steps"]'), 'the steps are behind their line as before');
  await f.change(() => f.read([...turn, ...notes('note', 5), ...steps('More', 9)]));
  whole('First'); whole('Last');
});

test("notes that come in one after another share one row, and one that is being read stays open", async t => {
  const f = await mountChat(t);
  const q = sel => f.w.document.querySelector(`.chat-scroll ${sel}`), all = sel => [...f.w.document.querySelectorAll(`.chat-scroll ${sel}`)];
  const tap = el => f.change(() => el.click());
  const note = (n, customType = 'plain-english') => ({ id: `n${n}`, role: 'assistant', customType, text: `Needs you: thing ${n}\n\nAll about ${n}.`, parts: [{ kind: 'text', text: `Needs you: thing ${n}\n\nAll about ${n}.` }] });
  const said = (id, text) => ({ id, role: 'assistant', text, stopReason: 'stop', parts: [{ kind: 'text', text }] });
  const turn = [user, said('a1', 'The answer.')];
  await f.change(() => f.read([...turn, note(1)]));
  assert.equal(q('[data-testid="custom-message-group"]'), null, 'one note is as it was');
  await tap(q('[data-testid="custom-message-toggle"]'));
  assert.equal(f.count('All about 1.'), 1);
  await f.change(() => f.read([...turn, note(1), note(2), note(3)]));
  assert.equal(all('[data-testid="custom-message-group"]').length, 1);
  assert.equal(f.count('All about 1.'), 1, 'still being read');
  assert.equal(q('[data-testid="custom-message-group-toggle"]').textContent, '3 notes', 'what they say is under it');
  await tap(q('[data-testid="custom-message-group-toggle"]'));
  assert.equal(all('[data-testid="custom-message-note"]').length, 0);
  assert.match(q('[data-testid="custom-message-group-toggle"]').textContent, /^3 notes · Needs you: thing 3$/, 'the newest says what it is about');
  assert.equal(all('[data-testid="turn-footer"]').length, 1, 'the buttons of the answer are still under them');
  await f.change(() => f.read([...turn, note(1), note(2), said('a2', 'Another answer.'), note(3), note(4, 'other')]));
  assert.deepEqual(all('[data-testid="custom-message-group-toggle"]').map(el => el.textContent), ['2 notes · Needs you: thing 2']);
  assert.equal(all('[data-testid="custom-message-note"]').length, 2, 'words between them, or another extension, keep them apart');
});
