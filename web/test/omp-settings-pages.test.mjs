import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const fromProject = (path) => JSON.stringify(resolve(root, path));
const project = "/fixture/project";
const code = await bundleDomFixture(`
  import {act, createElement as h} from ${JSON.stringify(require.resolve("react"))};
  import {createRoot} from ${JSON.stringify(require.resolve("react-dom/client"))};
  import {OmpSettingsPage} from ${fromProject("web/src/app/settings/OmpSettingsPage.tsx")};
  import {PluginsPage} from ${fromProject("web/src/app/settings/PluginsPage.tsx")};
  import {SkillsPage} from ${fromProject("web/src/app/settings/SkillsPage.tsx")};
  import {DaemonApi} from ${fromProject("web/src/runtime/rpc-client.ts")};
  const project=${JSON.stringify(project)};
  function setting(key,type,label,value,extras={},source="default") {
    return {key,value,source,schema:{type,label,description:label+" description",projectScope:false,...extras}};
  }
  const settings=[
    setting("retry.enabled","boolean","Retry failed requests",true),
    setting("retry.maxDelayMs","number","Maximum retry delay",500,{min:0,max:5000,unit:"ms"},"global"),
    setting("defaultThinkingLevel","enum","Default thinking","auto",{enum:["auto","high"]}),
    setting("enabledModels","string[]","Enabled models",["example/base"]),
    setting("edit.mode","string","Editing mode","apply"),
    setting("providers.cacheWarming","enum","Cache warming","off",{enum:["off","idle"]},"project"),
    setting("tier.openai","record","Service tier",{mode:"auto"}),
    setting("session.maxCost","number","Spending cap",null,{min:0,unit:"USD"}),
    setting("compaction.enabled","boolean","Auto-compaction",true),
    setting("modelRoles","record","Model roles",{}),
  ];
  const calls={reads:[],writes:[],links:[]};
  const plugins=[
    {name:"global-addon",scope:"user",enabled:true,version:"1.2.3",description:"A host extension",features:[{name:"format",enabled:true}]},
    {name:"project-addon",scope:"project",enabled:false},
  ];
  const skills=[
    {name:"lint",description:"Checks source quality",source:"User",enabled:true},
    {name:"format",description:"Rewrites prose",source:"Project",enabled:false},
  ];
  let failNext, release, delayNext=false;
  const api=new DaemonApi("");
  api.fetchJson=async (endpoint,init={})=>{
    const url=new URL(endpoint,location.origin);
    const resource=url.pathname.split("/").at(-1);
    const cwd=url.searchParams.get("cwd");
    if(init.method!=="POST") {
      calls.reads.push({resource,cwd});
      if(resource==="config") return {ok:true,settings:structuredClone(settings)};
      if(resource==="plugins") return {ok:true,plugins:structuredClone(cwd===project?plugins:[plugins[0]])};
      if(resource==="skills") return {ok:true,skills:structuredClone(skills)};
    }
    const body=JSON.parse(init.body);
    calls.writes.push({resource,...body});
    if(failNext) { const message=failNext; failNext=undefined; throw Error(message); }
    if(delayNext) { delayNext=false; await new Promise(resolve=>{release=resolve;}); }
    if(resource==="config") {
      const current=settings.find(row=>row.key===body.key);
      current.value=body.reset?2000:body.value;
      current.source=body.reset?"default":"global";
      return {ok:true,setting:structuredClone(current)};
    }
    if(resource==="plugins") {
      const plugin=plugins.find(item=>item.name===body.name && item.scope===body.scope);
      if(body.feature) plugin.features.find(item=>item.name===body.feature).enabled=body.enabled;
      else plugin.enabled=body.enabled;
      return {ok:true};
    }
    if(resource==="skills") {
      skills.find(item=>item.name===body.name).enabled=body.enabled;
      return {ok:true};
    }
    throw Error("Unexpected request: "+endpoint);
  };
  const pages={config:OmpSettingsPage,plugins:PluginsPage,skills:SkillsPage};
  window.fixture={act,calls,fail(message){failNext=message},delay(){delayNext=true},release(){release()},mount(page,canManage,cwd){
    const root=createRoot(document.getElementById("root"));
    root.render(h(pages[page],{api,canManage,cwd,onAgents:()=>calls.links.push("agents"),onCompaction:()=>calls.links.push("compaction")}));
    return ()=>root.unmount();
  }};
  window.structuredClone ??= value=>JSON.parse(JSON.stringify(value));
`);

async function fixture(t, page, { canManage = true, cwd = project } = {}) {
  const dom = createDomFixture(code);
  const { window: w } = dom;
  const f = w.fixture;
  let unmount;
  await f.act(async () => { unmount = f.mount(page, canManage, cwd); });
  t.after(async () => {
    try {
      await f.act(async () => unmount());
      assert.deepEqual(dom.blocked, []);
    } finally { dom.close(); }
  });
  const query = (selector) => w.document.querySelector(selector);
  const get = (selector) => {
    const el = query(selector);
    assert.equal(Boolean(el), true, selector);
    return el;
  };
  return {
    query, get,
    text: (selector) => get(selector).textContent,
    writes: () => JSON.parse(JSON.stringify(f.calls.writes)),
    reads: () => JSON.parse(JSON.stringify(f.calls.reads)),
    links: () => Array.from(f.calls.links),
    fail: f.fail,
    delay: f.delay,
    release: () => f.act(async () => f.release()),
    click: (selector) => f.act(async () => get(selector).click()),
    change: (selector, value) => f.act(async () => {
      const el = get(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
      el.dispatchEvent(new w.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    }),
  };
}

const row = (key) => `[data-testid="omp-setting-${key}"]`;
const field = (key, tag) => `${row(key)} ${tag}`;
const save = (key) => `${row(key)} button[type="submit"]`;

test("omp settings renders every schema control and saves typed values globally", async (t) => {
  const x = await fixture(t, "config");
  assert.deepEqual(x.reads(), [{ resource: "config", cwd: project }]);
  await x.click(field("retry.enabled", '[role="switch"]'));
  const number = x.get(field("retry.maxDelayMs", 'input[type="number"]'));
  assert.equal(number.min, "0");
  assert.equal(number.max, "5000");
  assert.match(x.text(row("retry.maxDelayMs")), /ms/);
  await x.change(field("retry.maxDelayMs", "input"), "1000");
  await x.click(save("retry.maxDelayMs"));
  await x.change(field("defaultThinkingLevel", "select"), "high");
  await x.click(save("defaultThinkingLevel"));
  await x.change(field("enabledModels", "textarea"), "example/base\n\n example/other ");
  await x.click(save("enabledModels"));
  await x.change(field("edit.mode", "input"), "replace");
  await x.click(save("edit.mode"));
  await x.change(field("tier.openai", "textarea"), '{"mode":"fast"}');
  await x.click(save("tier.openai"));
  await x.change(field("session.maxCost", "input"), "1.25");
  await x.click(save("session.maxCost"));
  assert.deepEqual(x.writes(), Object.entries({
    "retry.enabled": false,
    "retry.maxDelayMs": 1000,
    defaultThinkingLevel: "high",
    enabledModels: ["example/base", "example/other"],
    "edit.mode": "replace",
    "tier.openai": { mode: "fast" },
    "session.maxCost": 1.25,
  }).map(([key, value]) => ({ resource: "config", key, value, scope: "global" })));
});

test("omp settings explains project overrides, forwards omp's error and resets a global value", async (t) => {
  const x = await fixture(t, "config");
  assert.match(x.text(row("providers.cacheWarming")), /This project/);
  assert.equal(x.query(field("providers.cacheWarming", "select")), null);
  assert.match(x.text(row("retry.maxDelayMs")), /All projects/);
  assert.equal(x.query(row("compaction.enabled")), null);
  assert.equal(x.query(row("modelRoles")), null);
  await x.click('[data-testid="omp-settings-compaction"]');
  await x.click('[data-testid="omp-settings-agents"]');
  assert.deepEqual(x.links(), ["compaction", "agents"]);
  x.fail("Value was rejected by omp");
  await x.change(field("retry.maxDelayMs", "input"), "700");
  await x.click(save("retry.maxDelayMs"));
  assert.match(x.text(row("retry.maxDelayMs")), /Value was rejected by omp/);
  assert.equal(x.get(field("retry.maxDelayMs", "input")).value, "700");
  await x.click(`${row("retry.maxDelayMs")} [data-testid="omp-setting-reset"]`);
  assert.deepEqual(x.writes().at(-1), { resource: "config", key: "retry.maxDelayMs", scope: "global", reset: true });
  assert.match(x.text(row("retry.maxDelayMs")), /Default/);
  assert.equal(x.get(field("retry.maxDelayMs", "input")).value, "2000");
});

test("out-of-bounds numbers and invalid records are never sent to omp", async (t) => {
  const x = await fixture(t, "config");
  await x.change(field("retry.maxDelayMs", "input"), "5001");
  await x.click(save("retry.maxDelayMs"));
  assert.equal(x.get(field("retry.maxDelayMs", "input")).validity.rangeOverflow, true);
  await x.change(field("tier.openai", "textarea"), "[]");
  await x.click(save("tier.openai"));
  assert.match(x.text(row("tier.openai")), /Enter a JSON object/);
  assert.deepEqual(x.writes(), []);
});

test("a non-admin can read settings, plugins and skills without mutation controls", async (t) => {
  for (const [page, selector, name] of [
    ["config", row("defaultThinkingLevel"), /Default thinking/],
    ["plugins", '[data-testid="omp-plugin-global-addon"]', /global-addon/],
    ["skills", '[data-testid="omp-skill-lint"]', /lint/],
  ]) {
    const x = await fixture(t, page, { canManage: false });
    assert.match(x.text(selector), name);
    assert.match(x.text('[data-testid="omp-read-only"]'), /Only an admin device/);
    assert.equal(x.query(`${selector} input, ${selector} select, ${selector} button`), null);
    assert.deepEqual(x.writes(), []);
  }
});

test("plugins defaults to the user scope, refreshes feature state and targets project writes by cwd", async (t) => {
  const x = await fixture(t, "plugins");
  const globalRow = '[data-testid="omp-plugin-global-addon"]';
  const localRow = '[data-testid="omp-plugin-project-addon"]';
  assert.match(x.text(globalRow), /1\.2\.3.*A host extension/);
  assert.equal(x.query(localRow), null);
  x.delay();
  await x.click('[role="switch"][aria-label="format for global-addon"]');
  const feature = x.get('[role="switch"][aria-label="format for global-addon"]');
  assert.equal(feature.matches(":disabled") || feature.getAttribute("aria-disabled") === "true", true);
  await x.release();
  assert.equal(x.get('[role="switch"][aria-label="format for global-addon"]').getAttribute("aria-checked"), "false");
  await x.click('[data-testid="omp-plugins-scope"] [data-value="project"]');
  assert.equal(x.query(globalRow), null);
  await x.click(`${localRow} [role="switch"]`);
  assert.equal(x.get(`${localRow} [role="switch"]`).getAttribute("aria-checked"), "true");
  assert.deepEqual(x.writes(), [
    { resource: "plugins", name: "global-addon", feature: "format", scope: "user", enabled: false },
    { resource: "plugins", name: "project-addon", scope: "project", cwd: project, enabled: true },
  ]);
});

test("plugin errors keep the effective state and show omp's refusal", async (t) => {
  const x = await fixture(t, "plugins");
  const toggle = '[role="switch"][aria-label="global-addon"]';
  x.fail("Plugin cannot be changed");
  await x.click(toggle);
  assert.equal(x.get(toggle).getAttribute("aria-checked"), "true");
  assert.match(x.text('[data-testid="omp-plugins-page"]'), /Plugin cannot be changed/);
});

test("skills search matches title and description and toggles for all projects", async (t) => {
  const x = await fixture(t, "skills");
  const lint = '[data-testid="omp-skill-lint"]';
  const format = '[data-testid="omp-skill-format"]';
  await x.change('input[type="search"]', "PROSE");
  assert.equal(x.query(lint), null);
  assert.match(x.text(format), /Rewrites prose/);
  await x.click(`${format} [role="switch"]`);
  assert.equal(x.get(`${format} [role="switch"]`).getAttribute("aria-checked"), "true");
  assert.deepEqual(x.writes(), [{ resource: "skills", name: "format", scope: "global", cwd: project, enabled: true }]);
  await x.change('input[type="search"]', "lint");
  assert.equal(x.query(format), null);
  assert.equal(Boolean(x.query(lint)), true);
  await x.change('input[type="search"]', "no match");
  assert.match(x.text('[data-testid="omp-skills-page"]'), /No matching skills/);
});
