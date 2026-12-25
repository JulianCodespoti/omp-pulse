import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const from = (path) => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { FloatingNeedsYouCard } from ${from('app/inbox/FloatingNeedsYouCard.tsx')};
import { createOmpStore } from ${from('runtime/omp-store.ts')};
import { DaemonApi } from ${from('runtime/rpc-client.ts')};
import { writePairingToken } from ${from('platform/browser-storage.ts')};
const answers = [], opened = [], heard = new Set(), store = createOmpStore();
DaemonApi.prototype.answerDialog = async (...sent) => { answers.push(sent) };
writePairingToken('token');
let snapshot = { canMutate: true }, visible = [];
const inbox = { subscribe: (listener) => { heard.add(listener); return () => heard.delete(listener) }, getSnapshot: () => snapshot, view: () => ({ visible, unread: visible.length }), markRead() {} };
const controller = { notificationInbox: inbox, getStore: () => store, openSession: async (path) => { opened.push('chat ' + path) } };
const mount = createRoot(document.body.appendChild(document.createElement('div')));
window.fixture = {
  act, answers, opened, store,
  asks: (chat, extra) => act(async () => {
    visible = [{ kind: 'needs_input', notificationId: chat, sessionPath: '/' + chat, title: chat, body: 'Run it?', quickActions: { requestId: 'ask-' + chat, actions: [{ label: 'Approve', response: { confirmed: true } }, { label: 'Deny', response: { confirmed: false } }] }, ...extra }];
    snapshot = { ...snapshot };
    for (const listener of heard) listener();
  }),
  render: () => act(async () => mount.render(h(FloatingNeedsYouCard, { controller, sessionPath: '/here', onAnswer: (path) => opened.push('question ' + path) }))),
};
`);

test('a finger on one chat\'s Approve does not approve what the next chat asks', async (t) => {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  t.after(() => dom.close());
  await f.asks('first');
  await f.render();
  const approve = () => [...w.document.querySelectorAll('button')].find((button) => button.textContent === 'Approve');
  const down = (on) => f.act(async () => {
    const event = new w.Event('touchstart', { bubbles: true });
    event.touches = [{ clientX: 100, clientY: 700 }];
    w.document.elementFromPoint = () => on;
    on.dispatchEvent(event);
  });
  const lift = (on) => f.act(async () => {
    w.document.elementFromPoint = () => on;
    on.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await down(approve());
  await f.asks('second');
  await lift(approve());
  assert.equal(f.answers.length, 0);
  await down(approve());
  await lift(approve());
  assert.equal(JSON.stringify(f.answers), JSON.stringify([['/second', 'ask-second', { confirmed: true }]]));
});

test('a card with answers on it shows the whole question; any other opens it over this chat', async (t) => {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  t.after(() => dom.close());
  await f.asks('first', { body: 'Is it on?\nWireless debugging is off.' });
  await f.render();
  const card = () => w.document.querySelector('[data-testid="floating-needs-you"]');
  const open = () => w.document.querySelector('[data-testid="floating-needs-you-open"]');
  assert.doesNotMatch(card().querySelector('p').className, /line-clamp/, 'nothing to answer is cut off');
  await f.asks('second', { quickActions: undefined });
  assert.equal(open().textContent, 'Answer');
  await f.act(async () => open().click());
  // A permission is shown by its own chat, beside the call it is for.
  await f.act(async () => f.store.setState({ sessions: [{ path: '/third', title: 'third', sessionState: { pendingApproval: { toolName: 'bash' } } }] }));
  await f.asks('third', { quickActions: undefined });
  assert.equal(open().textContent, 'Open');
  await f.act(async () => open().click());
  assert.equal(JSON.stringify(f.opened), JSON.stringify(['question /second', 'chat /third']));
});
