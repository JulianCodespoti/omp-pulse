import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const react = JSON.stringify(require.resolve("react"));
const sheet = JSON.stringify(resolve(root, "web/src/app/ui/Sheet.tsx"));
const project = "/fixture/project";
const code = await bundleDomFixture(`
  import {act,createElement as h} from ${react};
  import {createRoot} from ${JSON.stringify(require.resolve("react-dom/client"))};
  import {AgentsPage} from ${JSON.stringify(resolve(root, "web/src/app/settings/AgentsPage.tsx"))};
  import {DaemonApi} from ${JSON.stringify(resolve(root, "web/src/runtime/rpc-client.ts"))};
  const path=${JSON.stringify(project)};
  const models=[
    {provider:"example",id:"base",name:"Base",reasoning:true,thinking:{efforts:["low"]}},
    {provider:"example",id:"careful",name:"Careful",reasoning:true,thinking:{efforts:["high","max"]}},
  ];
  const config={global:{roles:{slow:"example/base"},override:null,disabled:false},project:{roles:{}}};
  const calls={reads:[],models:[],writes:[]};
  let access="admin", refusal;
  DaemonApi.prototype.fetchJson=async (endpoint,init={})=>{
    const url=new URL(endpoint,location.origin);
    const cwd=url.searchParams.get("cwd");
    const scope=cwd===null?"global":"project";
    if(cwd!==null&&cwd!==path) throw Error("Unexpected project: "+cwd);
    if(url.pathname==="/api/device") return {device:{role:access}};
    if(init.method==="POST") {
      const body=JSON.parse(init.body);
      calls.writes.push({endpoint:url.pathname,...body});
      if(refusal) throw Error(refusal);
      if(access!=="admin" || (body.scope==="project"?body.cwd!==path:body.cwd!==undefined)) throw Error("Invalid scope or access");
      const target=config[body.scope];
      if(url.pathname==="/api/omp/agents") {
        if(body.scope!=="global") throw Error("Agent configuration is global-only");
        if("disabled" in body) target.disabled=body.disabled;
        if("model" in body || "thinking" in body) target.override=body.model||body.thinking?{model:body.model??undefined,thinking:body.thinking??undefined,source:body.scope}:null;
      } else if(url.pathname==="/api/omp/roles") target.roles[body.role]=body.model;
      else throw Error("Unexpected write: "+endpoint);
      return {ok:true};
    }
    if(url.pathname==="/api/omp/models") { calls.models.push(cwd);return {ok:true,models}; }
    if(url.pathname==="/api/omp/agents") {
      calls.reads.push(cwd);
      const local=scope==="project"?config.project:null;
      const disabledSource=config.global.disabled?"global":undefined;
      return {ok:true,agents:[{name:"reviewer",description:"Review proposed changes",source:"bundled",definitionModel:"@slow",definitionThinking:"low",
        override:config.global.override,disabled:!!disabledSource,disabledSource,projectScope:false}],roles:[
        {role:"slow",label:"Thinking",model:local?.roles.slow??config.global.roles.slow,source:local?.roles.slow?"project":"global",projectScope:true},
        {role:"image",label:"Image generation",model:local?.roles.image??config.global.roles.image,source:local?.roles.image?"project":config.global.roles.image?"global":"default",projectScope:true},
        {role:"custom",label:"Custom role",source:"default",projectScope:true},
      ]};
    }
    if(url.pathname==="/api/model-usage") return {ok:true,models:[]};
    throw Error("Unexpected request: "+endpoint);
  };
  window.fixture={act,calls,refuse(message){refusal=message},mount(role,cwd){
    access=role;const root=createRoot(document.getElementById("root"));root.render(h(AgentsPage,{cwd}));return ()=>root.unmount();
  }};
`, [{
  name: "agent-settings-sheet-shell",
  resolveId: (id, importer) => id.endsWith("/ui/Sheet") && /\/(AgentsPage|AgentEditor|ModelPicker)\.tsx$/.test(importer ?? "") ? "\0agents-sheet" : null,
  load: (id) => id === "\0agents-sheet" ? `
    import {createElement as h} from ${react};
    export * from ${sheet};
    export const BottomSheet=({open,testId,title,subHeader,children,footer})=>open?h("section",{"data-testid":testId,"aria-label":title},subHeader,children,footer):null;
  ` : null,
}]);

async function fixture(t, { role = "admin", cwd = project } = {}) {
  const dom = createDomFixture(code);
  const { window: w } = dom;
  const f = w.fixture;
  let unmount;
  await f.act(async () => { unmount = f.mount(role, cwd); });
  t.after(async () => {
    try {
      await f.act(async () => unmount());
      assert.deepEqual(dom.blocked, []);
    } finally { dom.close(); }
  });
  const query = (selector) => w.document.querySelector(selector);
  return {
    calls: f.calls,
    refuse: f.refuse,
    query,
    text: (selector) => query(selector)?.textContent,
    click: async (selector) => {
      const el = query(selector);
      assert.equal(Boolean(el), true, selector);
      await f.act(async () => el.click());
    },
    chooseThinking: async (level) => {
      const select = query('[data-testid="agent-thinking"]');
      assert.equal(Boolean(select), true);
      await f.act(async () => {
        select.value = level;
        select.dispatchEvent(new w.Event("change", { bubbles: true }));
      });
    },
    typeSelector: async (value) => {
      const input = query('[data-testid="role-model-selector"]');
      assert.equal(Boolean(input), true);
      await f.act(async () => {
        Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(input, value);
        input.dispatchEvent(new w.Event("input", { bubbles: true }));
      });
    },
  };
}

const scope = (value) => `[data-testid="agents-scope"] [data-value="${value}"]`;
const agentRow = '[data-testid="agent-setting-reviewer"]';
const roleRow = '[data-testid="role-setting-slow"]';
const modelChoice = '[data-testid="model-item"][data-model="example/careful"]';
const save = '[data-testid="agent-settings-save"]';

test("Agents defaults to all projects and shows inherited sources when switching", async (t) => {
  const x = await fixture(t);
  assert.equal(x.query(scope("global"))?.getAttribute("aria-checked"), "true");
  assert.match(x.text(agentRow), /Review proposed changes.*Bundled/);
  assert.match(x.text(roleRow), /example\/base.*All projects/);
  assert.match(x.text('[data-testid="role-setting-custom"]'), /Custom role.*Default/);
  await x.click(scope("project"));
  assert.equal(x.query(scope("project"))?.getAttribute("aria-checked"), "true");
  assert.deepEqual([...x.calls.reads], [null, project]);
  assert.match(x.text(roleRow), /example\/base.*All projects/);
  assert.match(x.text('[data-testid="agents-page"]'), /Switch to All projects to change them/);
  assert.equal(x.query(agentRow)?.tagName, "DIV");
  assert.equal(x.query(roleRow)?.tagName, "BUTTON");
});

test("This project is unavailable without a known working directory", async (t) => {
  const x = await fixture(t, { cwd: null });
  assert.equal(x.query(scope("project"))?.disabled, true);
  assert.deepEqual([...x.calls.reads], [null]);
});

test("An agent override uses the chosen model's thinking levels and can be cleared", async (t) => {
  const x = await fixture(t);
  await x.click(agentRow);
  await x.click('[data-testid="agent-choose-model"]');
  await x.click(modelChoice);
  assert.deepEqual([...x.calls.models], [null]);
  assert.deepEqual(Array.from(x.query('[data-testid="agent-thinking"]').options, (option) => option.value), ["", "off", "auto", "high", "max"]);
  assert.equal(x.calls.writes.length, 0);
  await x.chooseThinking("high");
  await x.click(save);
  assert.deepEqual({ ...x.calls.writes[0] }, {
    endpoint: "/api/omp/agents", name: "reviewer", scope: "global", model: "example/careful", thinking: "high",
  });
  assert.match(x.text(agentRow), /example\/careful.*All projects.*High/);
  await x.click(agentRow);
  await x.click('[data-testid="agent-clear-override"]');
  await x.click(save);
  assert.deepEqual({ ...x.calls.writes[1] }, {
    endpoint: "/api/omp/agents", name: "reviewer", scope: "global", model: null, thinking: null,
  });
  assert.match(x.text(agentRow), /@slow.*Default/);
});

test("Disabling an agent saves only the enabled state and can be undone", async (t) => {
  const x = await fixture(t);
  for (const disabled of [true, false]) {
    await x.click(agentRow);
    await x.click('[data-testid="agent-enabled"]');
    await x.click(save);
    assert.deepEqual({ ...x.calls.writes.at(-1) }, { endpoint: "/api/omp/agents", name: "reviewer", scope: "global", disabled });
    assert.equal(x.text(agentRow).includes("Off · All projects"), disabled);
  }
});

test("A model role can be assigned and its project assignment removed", async (t) => {
  const x = await fixture(t);
  await x.click(scope("project"));
  await x.click(roleRow);
  await x.click('[data-testid="role-choose-model"]');
  await x.click(modelChoice);
  assert.deepEqual([...x.calls.models], [project]);
  await x.click(save);
  assert.deepEqual({ ...x.calls.writes[0] }, { endpoint: "/api/omp/roles", role: "slow", model: "example/careful", scope: "project", cwd: project });
  assert.match(x.text(roleRow), /example\/careful.*This project/);
  await x.click(roleRow);
  await x.click('[data-testid="role-clear-model"]');
  await x.click(save);
  assert.equal(x.calls.writes[1].model, null);
  assert.match(x.text(roleRow), /example\/base.*All projects/);
});

test("Specialised roles accept a full selector rather than offering incompatible chat models", async (t) => {
  const x = await fixture(t);
  await x.click('[data-testid="role-setting-image"]');
  assert.equal(Boolean(x.query('[data-testid="role-choose-model"]')), false);
  await x.typeSelector("illustrator");
  assert.equal(x.query(save)?.disabled, true);
  await x.typeSelector("example/illustrator");
  await x.click(save);
  assert.deepEqual({ ...x.calls.writes[0] }, { endpoint: "/api/omp/roles", role: "image", scope: "global", model: "example/illustrator" });
});

test("A Control device can read both scopes but cannot edit", async (t) => {
  const x = await fixture(t, { role: "control" });
  assert.match(x.text('[data-testid="agents-read-only"]'), /Only an admin device/);
  await x.click(scope("project"));
  assert.equal(x.query(agentRow)?.tagName, "DIV");
  assert.equal(x.query(roleRow)?.tagName, "DIV");
  await x.click(agentRow);
  assert.equal(Boolean(x.query(save)), false);
  assert.deepEqual([...x.calls.models], []);
  assert.deepEqual([...x.calls.writes], []);
});

test("A failed write leaves the persisted setting alone and reports omp's error", async (t) => {
  const x = await fixture(t);
  x.refuse("Project configuration is read-only");
  await x.click(agentRow);
  await x.click('[data-testid="agent-enabled"]');
  await x.click(save);
  assert.match(x.text('[data-testid="agent-settings-error"]'), /Project configuration is read-only/);
  assert.equal(x.text(agentRow).includes("Off · All projects"), false);
  assert.equal(x.query(save)?.disabled, false);
});
