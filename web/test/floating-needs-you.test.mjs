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
const answers = [], heard = new Set(), store = createOmpStore();
DaemonApi.prototype.answerDialog = async (...sent) => { answers.push(sent) };
writePairingToken('token');
let snapshot = { canMutate: true }, visible = [];
const inbox = { subscribe: (listener) => { heard.add(listener); return () => heard.delete(listener) }, getSnapshot: () => snapshot, view: () => ({ visible, unread: visible.length }), markRead() {} };
const controller = { notificationInbox: inbox, getStore: () => store, openSession: async () => {} };
const mount = createRoot(document.body.appendChild(document.createElement('div')));
window.fixture = {
  act, answers,
  asks: (chat) => act(async () => {
    visible = [{ kind: 'needs_input', notificationId: chat, sessionPath: '/' + chat, title: chat, body: 'Run it?', quickActions: { requestId: 'ask-' + chat, actions: [{ label: 'Approve', response: { confirmed: true } }, { label: 'Deny', response: { confirmed: false } }] } }];
    snapshot = { ...snapshot };
    for (const listener of heard) listener();
  }),
  render: () => act(async () => mount.render(h(FloatingNeedsYouCard, { controller, sessionPath: '/here' }))),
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
