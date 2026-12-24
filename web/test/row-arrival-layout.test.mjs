import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// `content-visibility: auto` starts an element skipped and stands in for it at its
// contain-intrinsic-size (440px for a reply) until the next frame decides it is on screen. A reply
// that arrived at the live edge was a 440px block for a frame or two, the transcript below it
// jumping down and back with the follow scroll chasing both: measured on a phone-sized page as 17
// jumps of 350 to 400px across a 12-step turn. The newest rows are laid out at once.
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {ChatMessageRow} from ${JSON.stringify(resolve(root, 'web/src/app/chat/TranscriptRows.tsx'))};
const message = (role, id) => ({id, role, text: 'Hello there', parts: [{kind: 'text', text: 'Hello there'}]});
window.fixture = {act, mount(role) {
  const r = createRoot(document.getElementById('root')), shown = message(role, 'm1');
  return {unmount: () => r.unmount(), render: extra => r.render(h(ChatMessageRow, {message: shown, animate: false, bindings: {}, sessionPath: null, toolsLive: false, finalReply: false, latestThought: false, ...extra}))};
}};
`);

/** The row's element after it was drawn with each of `renders` in turn. */
async function mounted(t, role, ...renders) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture, r = w.fixture.mount(role);
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  for (const extra of renders) await act(async () => r.render(extra));
  return w.document.querySelector('[data-testid="chat-message"]');
}

test('an older row skips layout off screen; the newest rows are laid out at once', async t => {
  for (const role of ['assistant', 'user']) {
    assert.match((await mounted(t, role, { nearTail: false })).className, /content-visibility:auto/, `${role}, older`);
    assert.doesNotMatch((await mounted(t, role, { nearTail: true })).className, /content-visibility/, `${role}, near the tail`);
    assert.doesNotMatch((await mounted(t, role, { animate: true })).className, /content-visibility/, `${role}, arriving`);
  }
});

// A row leaves the newest three in the commit that adds the next message, and the browser decides then and there whether it is
// near the screen. When the window dropped rows at the top in that commit it was not, and the message being read was blank for
// a frame.
test('a row that was laid out for being new stays laid out when newer ones follow it', async t => {
  for (const role of ['assistant', 'user']) for (const arrived of [{ nearTail: true }, { animate: true }]) {
    assert.doesNotMatch((await mounted(t, role, arrived, { nearTail: false })).className, /content-visibility/, `${role}, ${Object.keys(arrived)}`);
  }
});
