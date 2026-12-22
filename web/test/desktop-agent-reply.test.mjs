import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
// The real reply box and Composer; the desktop link is controlled.
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { DesktopAgentReply } from ${JSON.stringify(resolve(root, 'web/src/app/tools/DesktopAgentReply.tsx'))};
import { DaemonApi } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
import { flushAllDraftWrites, clearAllDrafts } from ${JSON.stringify(resolve(root, 'web/src/app/composer/use-draft.ts'))};
const reads = [], sends = [];
DaemonApi.prototype.sendDesktopAgentFollowUp = (session, target, text) => {
  const deferred = Promise.withResolvers();
  sends.push({ session, target, text, ...deferred });
  return deferred.promise;
};
DaemonApi.prototype.getDesktopAgentFollowUp = (session, target, signal) => {
  const deferred = Promise.withResolvers();
  reads.push({ session, target, signal, ...deferred });
  return deferred.promise;
};
const target = overrides => ({ agentId: 'agent-one', expectedCreatedAt: 1000, expectedConnectionId: 'link-a', daemonInstanceId: 'daemon', bindingEpoch: 1, ...overrides });
window.fixture = { act, reads, sends, flushAllDraftWrites, clearAllDrafts, mount(overrides = {}, withAbove = false) {
  const reply = createRoot(document.getElementById('root'));
  reply.render(h(DesktopAgentReply, {
    sessionPath: '/synthetic/a', target: target(overrides), name: 'Worker', isCurrent: () => true, readout: null,
    above: withAbove ? h('p', { 'data-testid': 'above-probe' }, 'Selected target') : undefined,
  }));
  return { unmount: () => reply.unmount() };
} };
`);

async function fixture(t) {
  const dom = createDomFixture(code);
  const w = dom.window, { act, reads } = w.fixture;
  w.TextEncoder = TextEncoder;
  w.Element.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.scrollTo = () => { };
  const fetched = [];
  w.fetch = async url => { fetched.push(String(url)); throw new Error('Synthetic offline'); };
  let mounted = null;
  const close = async () => { if (mounted) { const view = mounted; mounted = null; await act(async () => view.unmount()); } };
  t.after(async () => {
    try { await close(); assert.deepEqual(dom.blocked, []); } finally { dom.close(); }
  });
  const query = selector => w.document.querySelector(selector);
  return {
    w, fetched, close,
    open: async (overrides, withAbove) => { await act(async () => { mounted = w.fixture.mount(overrides, withAbove); }); },
    available: index => act(async () => reads[index].resolve({ available: true })),
    unavailable: (index, reason) => act(async () => reads[index].resolve({ available: false, reason })),
    field: () => query('[data-testid="desktop-agent-reply"] textarea'),
    query,
    type: text => act(async () => {
      const field = query('[data-testid="desktop-agent-reply"] textarea');
      assert.ok(field, 'the reply field');
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(field, text);
      field.dispatchEvent(new w.Event('input', { bubbles: true }));
    }),
  };
}

test('a draft written for one agent creation never reaches a later agent that reuses its id', async t => {
  const f = await fixture(t);
  await f.open({ expectedCreatedAt: 1000 });
  await f.available(0);
  await f.type('Keep this for the first agent');
  await f.close();

  await f.open({ expectedCreatedAt: 2000 });
  await f.available(1);
  assert.equal(f.field().value, '', 'the replacement starts with its own empty draft');
  await f.close();

  await f.open({ expectedCreatedAt: 1000 });
  await f.available(2);
  assert.equal(f.field().value, 'Keep this for the first agent', 'the first agent keeps its draft');
  assert.deepEqual(f.fetched, []);
});

test('a draft written on one desktop connection never reaches the same agent on another', async t => {
  const f = await fixture(t);
  await f.open({ expectedConnectionId: 'link-a' });
  await f.available(0);
  await f.type('Connection A draft');
  await f.close();

  await f.open({ expectedConnectionId: 'link-b' });
  await f.available(1);
  assert.equal(f.field().value, '');
});

test('the caller’s content sits over the field, and over the reason when no field shows', async t => {
  const f = await fixture(t);
  await f.open({ expectedCreatedAt: 1000 }, true);
  await f.available(0);
  assert.equal(f.query('[data-testid="desktop-agent-reply"] [data-testid="above-probe"]')?.textContent, 'Selected target');
  assert.equal(Boolean(f.field()), true, 'the field is still there');
  await f.close();

  await f.open({ expectedCreatedAt: 2000 }, true);
  await f.unavailable(1, 'This agent is parked; continue it on the computer');
  const reply = f.query('[data-testid="desktop-agent-reply"]');
  const probe = reply.querySelector('[data-testid="above-probe"]');
  const notice = reply.querySelector('[role="alert"]');
  assert.equal(Boolean(probe && notice), true, 'both the content and the reason render');
  assert.equal(Boolean(probe.compareDocumentPosition(notice) & f.w.Node.DOCUMENT_POSITION_FOLLOWING), true, 'the content is above the reason');
  assert.equal(reply.querySelector('textarea'), null, 'a reply that cannot be taken offers no field');
  assert.match(notice.textContent, /parked; continue it on the computer/);
});

test('nothing is added when the caller offers nothing above', async t => {
  const f = await fixture(t);
  await f.open();
  await f.available(0);
  assert.equal(f.query('[data-testid="above-probe"]'), null);
});

for (const settleBeforeClose of [true, false]) test(`unconfirmed reply still blocks duplicates after reopening (settled first: ${settleBeforeClose})`, async t => {
  const f = await fixture(t);
  const { act, sends } = f.w.fixture;
  const button = () => f.query('[data-testid="composer-send-btn"]');
  const timeout = () => act(async () => sends[0].reject(Object.assign(new Error('Timeout'), { status: 504 })));
  await f.open(); await f.available(0); await f.type('review this');
  await act(async () => button().click());
  assert.equal(sends.length, 1);
  if (settleBeforeClose) await timeout();
  await f.close(); await f.open(); await f.available(1);
  if (!settleBeforeClose) {
    assert.ok(button().disabled);
    await timeout();
  }
  assert.equal(f.field().value, 'review this');
  assert.match(f.w.document.body.textContent, /Delivery is unconfirmed/);
  assert.ok(button().disabled);
  const acknowledge = [...f.w.document.querySelectorAll('button')].find(b => b.textContent.includes('checked the desktop'));
  await act(async () => acknowledge.click());
  assert.equal(sends.length, 1, 'checking never resends');
  assert.equal(button().disabled, false);
  assert.equal(f.field().value, 'review this');
});

test('a full device keeps edits across chat changes, blocks reload and lets the user retry saving', async t => {
  const f = await fixture(t);
  const { act, flushAllDraftWrites, clearAllDrafts } = f.w.fixture;
  await f.open(); await f.available(0); await f.type('prefix');
  await act(async () => flushAllDraftWrites());
  const storage = f.w.Storage.prototype, set = storage.setItem;
  storage.setItem = function(key, value) {
    if (key.startsWith('omp-draft:')) throw new Error('Quota exceeded');
    set.call(this, key, value);
  };
  await f.type('prefix and new text');
  await act(async () => f.w.dispatchEvent(new f.w.Event('blur')));
  assert.ok(f.query('[data-testid=draft-storage-warning]'));
  await f.close(); await f.open({ expectedCreatedAt: 2000 }); await f.available(1);
  assert.equal(f.field().value, '');
  assert.throws(flushAllDraftWrites, /draft/i);
  await f.close(); await f.open(); await f.available(2);
  assert.equal(f.field().value, 'prefix and new text');
  storage.setItem = set;
  await act(async () => flushAllDraftWrites());
  assert.equal(f.query('[data-testid=draft-storage-warning]'), null);
  await f.close(); await f.open(); await f.available(3);
  assert.equal(f.field().value, 'prefix and new text');
  await f.type('unpair before autosave');
  await act(async () => clearAllDrafts());
  await f.close(); await f.open(); await f.available(4);
  assert.equal(f.field().value, '');
});
