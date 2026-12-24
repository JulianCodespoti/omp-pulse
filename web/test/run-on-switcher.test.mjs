import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {RunOnSwitcher} from ${JSON.stringify(resolve(root, 'web/src/app/RunOnSwitcher.tsx'))};
import {DrawerComputerRow} from ${JSON.stringify(resolve(root, 'web/src/app/nav/DrawerComputerRow.tsx'))};
import {reportLinkError,reportLinkOk} from ${JSON.stringify(resolve(root, 'web/src/runtime/link-state.ts'))};
import {usePanels,resetPanels} from ${JSON.stringify(resolve(root, 'web/src/app/nav/panels.ts'))};
import {registerDraftAttachmentFlusher} from ${JSON.stringify(resolve(root,'web/src/runtime/offline-queue.ts'))};
const panels={settingsPage:null};
function PanelProbe(){panels.settingsPage=usePanels().settingsPage;return null}
window.fixture={act,registerDraftAttachmentFlusher,panels,reportLinkError,reportLinkOk,resetPanels,
  mount(){const r=createRoot(document.getElementById('root'));r.render(h(RunOnSwitcher));return{unmount:()=>r.unmount()}},
  mountDrawer(){const r=createRoot(document.getElementById('root'));r.render(h('div',null,h(DrawerComputerRow,{className:'row'}),h(PanelProbe)));return{unmount:()=>r.unmount()}}};
`);
const STUDIO = 'https://studio.example-tailnet.ts.net/app/', DESK = 'https://desk.example-tailnet.ts.net/app/';
async function fixture(t, state, { drawer = false, statuses = {}, useReply = '{"ok":true}', pages = false } = {}) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture, calls = [], statusCalls = [], shared = {};
  w.fixture.resetPanels(); w.fixture.reportLinkOk();
  if (state) w.OmpLocal = {
    state: () => JSON.stringify({ phase: 'ready', progress: -1, downloadBytes: 0, ...state }), setMode: m => calls.push(['setMode', m]),
    computerStatus: active => { statusCalls.push(active); return active ? JSON.stringify(statuses) : '{}' },
    useComputer: u => { calls.push(['useComputer', u]); return useReply },
    ...(pages ? { shared: name => shared[name] ?? '', share: (name, value) => { shared[name] = value }, openListOn: u => { calls.push(['openListOn', u]); return useReply } } : {})
  };
  let mounted; await act(async () => { mounted = drawer ? w.fixture.mountDrawer() : w.fixture.mount() });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
  const q = s => w.document.querySelector(s), all = s => [...w.document.querySelectorAll(s)];
  return { w, f: w.fixture, act, calls, statusCalls, shared, q, all };
}

test('hidden in a browser and with only one place to run', async t => {
  assert.equal((await fixture(t, null)).q('[data-testid="run-on-switcher"]'), null);
  const one = await fixture(t, { mode: 'laptop', supported: true, installed: false, laptopUrl: STUDIO, computers: [STUDIO] });
  assert.equal(one.q('[data-testid="run-on-switcher"]'), null);
});

test('names where it runs and switches to the phone or another computer', async t => {
  const f = await fixture(t, { mode: 'laptop', supported: true, installed: true, laptopUrl: STUDIO, computers: [STUDIO, DESK] });
  assert.equal(f.q('[data-testid="run-on-switcher"]').textContent, 'studio');
  await f.act(async () => f.q('[data-testid="run-on-switcher"]').click());
  const options = () => f.all('[data-testid="run-on-switcher-option"]');
  assert.equal(options().length, 3);
  await f.act(async () => options().find(o => o.textContent.includes('studio')).click());
  assert.deepEqual(f.calls, [], 'the one in use does nothing');
  await f.act(async () => options().find(o => o.textContent.includes('desk')).click());
  assert.deepEqual(f.calls, [['useComputer', DESK]]);
});

test('from the phone, a computer is one tap away', async t => {
  const f = await fixture(t, { mode: 'phone', supported: true, installed: true, laptopUrl: STUDIO, computers: [STUDIO] });
  assert.equal(f.q('[data-testid="run-on-switcher"]').textContent, 'This phone');
  await f.act(async () => f.q('[data-testid="run-on-switcher"]').click());
  await f.act(async () => f.all('[data-testid="run-on-switcher-option"]').find(o => o.textContent.includes('studio')).click());
  assert.deepEqual(f.calls, [['useComputer', STUDIO]]);
});

test('when the current machine is down, the drawer dropdown still opens to switch to working machines', async t => {
  const f = await fixture(t, { mode: 'laptop', supported: false, installed: false, laptopUrl: STUDIO, computers: [STUDIO, DESK] }, {
    drawer: true, statuses: { [STUDIO]: 'offline', [DESK]: 'online' }
  });
  await f.act(async () => { f.f.reportLinkError(new f.w.TypeError('Failed to fetch')) });
  const row = f.q('[data-testid="switcher-computer"]');
  assert.equal(row.dataset.state, 'unreachable');
  await f.act(async () => row.click());
  assert.equal(f.f.panels.settingsPage ?? null, null, 'tapping a switchable row opens the dropdown instead of navigating away');
  const options = f.all('[data-testid="run-on-switcher-option"]');
  assert.equal(options.length, 2);
  const desk = options.find(o => o.textContent.includes('desk'));
  assert.ok(desk.textContent.includes('Online'), desk.textContent);
  assert.ok(f.q('[data-testid="switcher-computer-troubleshoot"]'), 'connection details remains one tap away');
  await f.act(async () => desk.click());
  assert.deepEqual(f.calls, [['useComputer', DESK]]);
});

test('malformed saved URLs do not break switching and refusals re-enable the menu', async t => {
  const f = await fixture(t, { mode: 'laptop', supported: false, installed: false, laptopUrl: STUDIO, computers: [STUDIO, 'not-a-url', DESK] }, {
    useReply: '{"ok":false,"error":"Refused by shell"}'
  });
  await f.act(async () => f.q('[data-testid="run-on-switcher"]').click());
  const options = () => f.all('[data-testid="run-on-switcher-option"]');
  assert.equal(options().length, 2);
  await f.act(async () => options().find(o => o.textContent.includes('desk')).click());
  assert.deepEqual(f.calls, [['useComputer', DESK]]);
  assert.equal(options().find(o => o.textContent.includes('desk')).hasAttribute('data-disabled'), false);
});

test('two choices before the next render start one switch; a failed native call leaves switching usable', async t => {
  const f = await fixture(t, { mode: 'laptop', supported: true, installed: true, laptopUrl: STUDIO, computers: [STUDIO, DESK] });
  await f.act(async () => f.q('[data-testid="run-on-switcher"]').click());
  const pick = name => f.all('[data-testid="run-on-switcher-option"]').find(o => o.textContent.includes(name)).click();
  f.w.OmpLocal.setMode = () => { throw new Error('Shell unavailable'); };
  await f.act(async () => pick('This phone'));
  await f.act(async () => { pick('desk'); pick('desk'); });
  assert.deepEqual(f.calls, [['useComputer', DESK]]);
});

test('switching machines waits for attachments, refuses a failed save and permits a deliberate retry', async t => {
  const f = await fixture(t, { mode: 'laptop', supported: true, installed: true, laptopUrl: STUDIO, computers: [STUDIO, DESK] });
  const pending = Promise.withResolvers();
  const remove = f.f.registerDraftAttachmentFlusher(() => pending.promise);
  const pick = async () => {
    if (!f.q('[data-testid="run-on-switcher-option"]')) await f.act(async () => f.q('[data-testid="run-on-switcher"]').click());
    await f.act(async () => f.all('[data-testid="run-on-switcher-option"]').find(o => o.textContent.includes('desk')).click());
  };
  await pick();
  assert.deepEqual(f.calls, []);
  await f.act(async () => pending.reject(new Error('Unsaved photo')));
  assert.deepEqual(f.calls, []);
  remove(); await pick();
  assert.deepEqual(f.calls, [['useComputer', DESK]]);
});

const TWO = { mode: 'laptop', supported: false, installed: false, laptopUrl: STUDIO, computers: [STUDIO, DESK] };
test('over the list, the choice is whose chats it holds: all of them, or one computer\'s on its own page', async t => {
  const f = await fixture(t, TWO, { drawer: true, pages: true });
  await f.act(async () => f.q('[data-testid="switcher-computer"]').click());
  assert.ok(f.q('[data-testid="run-on-switcher-all"] [aria-label="Selected"]') ?? f.q('[data-testid="run-on-switcher-all"][aria-checked="true"]'), f.q('[data-testid="run-on-switcher-all"]').outerHTML);
  await f.act(async () => f.all('[data-testid="run-on-switcher-option"]').find(o => o.textContent.includes('desk')).click());
  assert.deepEqual(f.calls, [['openListOn', DESK]]);
  assert.equal(f.shared.computer, new URL(DESK).origin, 'desk\'s page finds the list narrowed to it');
});

test('a refusal to go there leaves every chat in the list', async t => {
  const f = await fixture(t, TWO, { drawer: true, pages: true, useReply: '{"ok":false,"error":"Refused by shell"}' });
  await f.act(async () => f.q('[data-testid="switcher-computer"]').click());
  await f.act(async () => f.all('[data-testid="run-on-switcher-option"]').find(o => o.textContent.includes('desk')).click());
  assert.equal(f.shared.computer, '');
});

test('an app from before pages has no list of all computers to choose', async t => {
  const f = await fixture(t, TWO, { drawer: true });
  await f.act(async () => f.q('[data-testid="switcher-computer"]').click());
  assert.equal(f.q('[data-testid="run-on-switcher-all"]'), null);
  await f.act(async () => f.all('[data-testid="run-on-switcher-option"]').find(o => o.textContent.includes('desk')).click());
  assert.deepEqual(f.calls, [['useComputer', DESK]]);
});
