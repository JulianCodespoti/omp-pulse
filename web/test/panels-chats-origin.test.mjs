import assert from 'node:assert/strict';
import test from 'node:test';

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from '../node_modules/rolldown/dist/index.mjs';

// panels.ts reaches ./navigate by an extensionless import, which plain Node
// cannot resolve, so the real module is bundled first.
const root = fileURLToPath(new URL('../../', import.meta.url));
const build = await rolldown({
  input: 'panels-fixture',
  platform: 'node',
  transform: { define: { 'import.meta.env': JSON.stringify({}) } },
  plugins: [{
    name: 'panels-fixture',
    resolveId: (id) => (id === 'panels-fixture' ? '\0panels-fixture' : null),
    load: (id) => (id === '\0panels-fixture' ? `export * from ${JSON.stringify(resolve(root, 'web/src/app/nav/panels.ts'))};` : null),
  }],
});
let panels;
try {
  const generated = await build.generate({ format: 'esm', codeSplitting: false });
  panels = await import(`data:text/javascript;base64,${Buffer.from(generated.output[0].code).toString('base64')}`);
} finally {
  await build.close();
}
const {
  forgetChatsOrigin,
  openAllChats,
  openProjectChats,
  rememberChatsOrigin,
  reopenChatsOrigin,
  resetPanels,
  setPanelsSession,
} = panels;

// Without a document, navigate() applies the update at once, so these calls
// run the whole transition in node.

test('a chat opened from the Chats page is reopened once by Back', () => {
  resetPanels();
  openAllChats('search');
  rememberChatsOrigin('/a');
  resetPanels();
  assert.equal(reopenChatsOrigin('/a'), true);
  assert.equal(reopenChatsOrigin('/a'), false, 'the next Back behaves as before');
  resetPanels();
});

test('a chat opened any other way forgets the page', () => {
  resetPanels();
  openAllChats('all');
  rememberChatsOrigin('/a');
  resetPanels();
  rememberChatsOrigin('/a');
  assert.equal(reopenChatsOrigin('/a'), false);
});

test('another chat, or leaving for home, drops the memory', () => {
  resetPanels();
  openProjectChats('/work', 'all');
  rememberChatsOrigin('/a');
  resetPanels();
  setPanelsSession('/b');
  assert.equal(reopenChatsOrigin('/a'), false, 'switching chats voids it');

  openAllChats('all');
  rememberChatsOrigin('/c');
  resetPanels();
  forgetChatsOrigin();
  assert.equal(reopenChatsOrigin('/c'), false);
  setPanelsSession(null);
});

test('the memory belongs to the chat that was opened', () => {
  resetPanels();
  openAllChats('all');
  rememberChatsOrigin('/a');
  resetPanels();
  assert.equal(reopenChatsOrigin('/other'), false);
});
