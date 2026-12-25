import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const react = JSON.stringify(require.resolve("react"));
const sheetPath = JSON.stringify(resolve(root, "web/src/app/ui/Sheet.tsx"));
const fromProject = (path) => JSON.stringify(resolve(root, path));
const project = "/fixture/project";

const code = await bundleDomFixture(`
  import {act, createElement as h} from ${react};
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
  const calls={reads:[],writes:[],deletes:[],links:[]};
  const plugins=[
    {name:"global-addon",scope:"user",enabled:true,version:"1.2.3",description:"A host extension",features:[{name:"format",enabled:true}]},
    {name:"project-addon",scope:"project",enabled:false},
  ];
  const skills=[
    {name:"lint",description:"Checks source quality",source:"native:user",enabled:true,removable:true},
    {name:"format",description:"Rewrites prose",source:"native:project",enabled:false,removable:false},
  ];
  let failNext, release, delayNext=false, customSettings=null;
  const api=new DaemonApi("");
  api.fetchJson=async (endpoint,init={})=>{
    const url=new URL(endpoint,location.origin);
    const parts=url.pathname.split("/").filter(Boolean);
    const resource=parts.slice(2).join("/");
    const cwd=url.searchParams.get("cwd");
    const activeSettings=customSettings??settings;
    if(init.method==="DELETE") {
      const body=JSON.parse(init.body);
      calls.deletes.push({resource,...body});
      if(failNext) { const message=failNext; failNext=undefined; throw Error(message); }
      const idx=skills.findIndex(item=>item.name===body.name);
      if(idx>=0) skills.splice(idx,1);
      return {ok:true};
    }
    if(init.method!=="POST") {
      calls.reads.push({resource,cwd});
      if(resource==="config") return {ok:true,settings:structuredClone(activeSettings)};
      if(resource==="plugins") return {ok:true,plugins:structuredClone(cwd===project?plugins:[plugins[0]])};
      if(resource==="skills") return {ok:true,skills:structuredClone(skills)};
      if(resource==="skills/content") {
        const name=url.searchParams.get("name");
        const hit=skills.find(item=>item.name===name);
        return {ok:true,skill:{...hit,content:"---\\nname: "+name+"\\n---\\n# "+name+" guide\\nAlways lint first.",truncated:false}};
      }
    }
    const body=JSON.parse(init.body);
    calls.writes.push({resource,...body});
    if(failNext) { const message=failNext; failNext=undefined; throw Error(message); }
    if(delayNext) { delayNext=false; await new Promise(resolve=>{release=resolve;}); }
    if(resource==="config") {
      const current=activeSettings.find(row=>row.key===body.key);
      current.value=body.reset?(current.schema.type==="boolean"?false:2000):body.value;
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
  window.fixture={act,calls,setSettings(next){customSettings=next},fail(message){failNext=message},delay(){delayNext=true},release(){release()},mount(page,canManage,cwd){
    const root=createRoot(document.getElementById("root"));
    root.render(h(pages[page],{api,canManage,cwd,onCompaction:()=>calls.links.push("compaction")}));
    return ()=>root.unmount();
  }};
  window.structuredClone ??= value=>JSON.parse(JSON.stringify(value));
`, [{
  name: "omp-settings-sheet-inline",
  resolveId: (id, importer) => id.endsWith("/ui/Sheet") && /\/(OmpSettingsPage|SkillsPage)\.tsx$/.test(importer ?? "") ? "\0omp-sheet" : null,
  load: (id) => id === "\0omp-sheet" ? `
    import {createElement as h} from ${react};
    export * from ${sheetPath};
    export const BottomSheet=({open,testId,title,headerActions,children,footer})=>open?h("section",{"data-testid":testId,"aria-label":title},headerActions,children,footer):null;
    export const ConfirmSheet=({open,testId,title,confirmLabel,onConfirm,children})=>open?h("section",{"data-testid":testId,"aria-label":title},children,h("button",{type:"button","data-testid":"confirm-sheet-confirm",onClick:onConfirm},confirmLabel)):null;
  ` : null,
}]);

async function fixture(t, page, { canManage = true, cwd = project, settingsOverride = null } = {}) {
  const dom = createDomFixture(code);
  const { window: w } = dom;
  const f = w.fixture;
  if (settingsOverride) f.setSettings(settingsOverride);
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
    deletes: () => JSON.parse(JSON.stringify(f.calls.deletes)),
    reads: () => JSON.parse(JSON.stringify(f.calls.reads)),
    links: () => Array.from(f.calls.links),
    fail: f.fail,
    delay: f.delay,
    release: () => f.act(async () => f.release()),
    click: (selector) => f.act(async () => get(selector).click()),
    change: (selector, value) => f.act(async () => {
      const el = get(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
      el.dispatchEvent(new w.Event("input", { bubbles: true }));
    }),
  };
}

const row = (key) => `[data-testid="omp-setting-${key}"]`;
const sheet = '[data-testid="omp-setting-sheet"]';

test("omp settings uses compact rows, instant switches/menus and focused edit sheets", async (t) => {
  const x = await fixture(t, "config");
  assert.deepEqual(x.reads(), [{ resource: "config", cwd: project }]);
  // No raw <select> elements anywhere on the page.
  assert.equal(x.query("select"), null);
  await x.click('[data-testid="omp-settings-all"]');
  // Instant boolean toggle
  await x.click(`${row("retry.enabled")} [role="switch"]`);
  // Number edited in a focused sheet
  await x.click(row("retry.maxDelayMs"));
  assert.match(x.text(sheet), /ms/);
  await x.change(`${sheet} input[type="number"]`, "1000");
  await x.click('[data-testid="omp-setting-save"]');
  // Enum picked via floating DropdownMenu (ChoiceRow)
  await x.click(row("defaultThinkingLevel"));
  await x.click('[data-testid="omp-option-defaultThinkingLevel-high"]');
  // String[] edited as chips in sheet
  await x.click(row("enabledModels"));
  await x.change(`${sheet} input`, "example/other");
  await x.click('[data-testid="omp-setting-save"]');
  // String edited in sheet
  await x.click('[data-testid="omp-settings-tab-files"]');
  await x.click(row("edit.mode"));
  await x.change(`${sheet} input`, "replace");
  await x.click('[data-testid="omp-setting-save"]');
  // Record edited in sheet
  await x.click('[data-testid="omp-settings-tab-providers"]');
  await x.click(row("tier.openai"));
  await x.change(`${sheet} textarea`, '{"mode":"fast"}');
  await x.click('[data-testid="omp-setting-save"]');
  // USD cost edited in sheet
  await x.click('[data-testid="omp-settings-tab-model"]');
  await x.click(row("session.maxCost"));
  await x.change(`${sheet} input`, "1.25");
  await x.click('[data-testid="omp-setting-save"]');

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
  assert.equal(x.query(row("compaction.enabled")), null);
  assert.equal(x.query(row("modelRoles")), null);
  await x.click('[data-testid="omp-settings-compaction"]');
  assert.deepEqual(x.links(), ["compaction"]);

  await x.click('[data-testid="omp-settings-all"]');
  await x.click('[data-testid="omp-settings-tab-providers"]');
  assert.match(x.text(row("providers.cacheWarming")), /Set by this project/);
  assert.equal(x.get(row("providers.cacheWarming")).tagName, "DIV");
  await x.click('[data-testid="omp-settings-tab-model"]');
  x.fail("Value was rejected by omp");
  await x.click(row("retry.maxDelayMs"));
  await x.change(`${sheet} input[type="number"]`, "700");
  await x.click('[data-testid="omp-setting-save"]');
  assert.match(x.text('[data-testid="omp-setting-error"]'), /Value was rejected by omp/);

  await x.click('[data-testid="omp-setting-reset"]');
  assert.deepEqual(x.writes().at(-1), { resource: "config", key: "retry.maxDelayMs", scope: "global", reset: true });
  assert.match(x.text(row("retry.maxDelayMs")), /2s/);
});

test("out-of-bounds numbers and invalid records are never sent to omp", async (t) => {
  const x = await fixture(t, "config");
  await x.click('[data-testid="omp-settings-all"]');
  await x.click(row("retry.maxDelayMs"));
  await x.change(`${sheet} input[type="number"]`, "5001");
  await x.click('[data-testid="omp-setting-save"]');
  assert.match(x.text('[data-testid="omp-setting-error"]'), /allowed range/);
  await x.click('[data-testid="omp-settings-tab-providers"]');
  await x.click(row("tier.openai"));
  await x.change(`${sheet} textarea`, "[]");
  await x.click('[data-testid="omp-setting-save"]');
  assert.match(x.text('[data-testid="omp-setting-error"]'), /Enter a JSON object/);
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
    assert.equal(x.query(`${selector} [role="switch"], ${selector} input, ${selector} select`), null);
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

test("skills uses SearchField, toggles globally, reads SKILL.md and deletes removable skills", async (t) => {
  const x = await fixture(t, "skills");
  const lint = '[data-testid="omp-skill-lint"]';
  const format = '[data-testid="omp-skill-format"]';
  // Uses shared SearchField
  assert.ok(x.query('[data-slot="search-field"] [data-testid="omp-skills-search"]'));
  await x.change('[data-testid="omp-skills-search"]', "PROSE");
  assert.equal(x.query(lint), null);
  await x.click(`${format} [role="switch"]`);
  assert.equal(x.get(`${format} [role="switch"]`).getAttribute("aria-checked"), "true");
  assert.deepEqual(x.writes(), [{ resource: "skills", name: "format", scope: "global", cwd: project, enabled: true }]);

  // Tap a skill row to open and read its SKILL.md instructions, and delete removable user skills
  await x.change('[data-testid="omp-skills-search"]', "lint");
  assert.equal(x.query(format), null);
  await x.click(`${lint} [data-slot="row-button"], ${lint} button[data-slot="row"]`);
  assert.match(x.text('[data-testid="omp-skill-markdown"]'), /Always lint first/);
  await x.click('[data-testid="omp-skill-delete"]');
  await x.click('[data-testid="confirm-sheet-confirm"]');
  assert.deepEqual(x.deletes(), [{ resource: "skills", name: "lint", cwd: project }]);
  assert.equal(x.query(lint), null);
});

test("full omp catalog groups into searchable categories, surfaces modified overrides and resets inline", async (t) => {
  const large = [
    { key: "defaultThinkingLevel", value: "high", source: "default", schema: { type: "enum", enum: ["auto", "high"], label: "Default thinking", description: "Reasoning effort", tab: "model", group: "Thinking", projectScope: false } },
    { key: "composer.tokenRate", value: true, source: "global", schema: { type: "boolean", label: "Generation rate", description: "Show live tok/s readout", tab: "appearance", group: "Composer", projectScope: false } },
    { key: "task.isolation.mode", value: "auto", source: "default", schema: { type: "enum", enum: ["auto", "worktree", "none"], label: "Isolation Backend", description: "Worktree backend for isolated subagents", tab: "tasks", group: "Isolation", projectScope: false } },
    ...Array.from({ length: 28 }, (_, i) => ({
      key: `tools.sample${i}`,
      value: false,
      source: "default",
      schema: { type: "boolean", label: `Sample tool ${i}`, description: `Tool option ${i}`, tab: "tools", group: "General", projectScope: false },
    })),
  ];
  const x = await fixture(t, "config", { settingsOverride: large });
  // The page opens on the short list, with one row for what was changed and one for everything
  assert.equal(x.query('[data-testid="omp-settings-tabs"]'), null);
  assert.ok(x.query(row("defaultThinkingLevel")));
  assert.equal(x.query(row("composer.tokenRate")), null);
  assert.match(x.text('[data-testid="omp-settings-tab-modified"]'), /Customised1/);
  await x.click('[data-testid="omp-settings-all"]');
  assert.ok(x.query('[data-testid="omp-settings-tabs"]'));
  assert.ok(x.query('[data-testid="omp-settings-tab-modified"]'));
  assert.ok(x.query(row("defaultThinkingLevel")));
  assert.equal(x.query(row("task.isolation.mode")), null);

  // Switch to the Terminal tab and reset a modified switch in its sheet
  await x.click('[data-testid="omp-settings-tab-appearance"]');
  assert.ok(x.query(row("composer.tokenRate")));
  await x.click(`${row("composer.tokenRate")} [data-slot="row-button"]`);
  await x.click('[data-testid="omp-setting-reset"]');
  assert.deepEqual(x.writes(), [{ resource: "config", key: "composer.tokenRate", scope: "global", reset: true }]);

  // Search finds settings across any category immediately without leaving the screen
  await x.change('[data-testid="omp-settings-search"]', "isolation");
  assert.ok(x.query('[data-testid="omp-settings-search-results"]'));
  assert.ok(x.query(row("task.isolation.mode")));
  assert.equal(x.query(row("composer.tokenRate")), null);
});
