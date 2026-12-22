import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const from = (path) => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import { OmpSessionController } from ${from('runtime/omp-session-controller.ts')};
import { createOmpStore } from ${from('runtime/omp-store.ts')};
import { getPinnedPaths, markSeen, togglePin } from ${from('app/session-format.ts')};
import { imageBox, noteImageSize } from ${from('app/parts/image-sizes.ts')};
import { madeBefore, noteMade } from ${from('app/chat/made-files-known.ts')};
import { watchChat, watchedChat } from ${from('app/chat/watched-chat.ts')};
import { DIRP_HOME_KEY, DIRP_LAST_KEY, writeBrowserPreference } from ${from('platform/browser-storage.ts')};
const controller = new OmpSessionController(createOmpStore(), 'token', 'http://daemon.test');
window.fixture = { controller, getPinnedPaths, markSeen, togglePin, imageBox, noteImageSize, madeBefore, noteMade, watchChat, watchedChat, DIRP_HOME_KEY, DIRP_LAST_KEY, writeBrowserPreference };
`);

test('an unpaired phone keeps no name of a chat, a folder, a file or a picture of that computer', async (t) => {
  const dom = createDomFixture(code), f = dom.window.fixture, storage = dom.window.localStorage;
  t.after(() => dom.close());
  const chat = '/home/me/.omp/sessions/secret-client.jsonl';
  f.togglePin(chat);
  f.markSeen(chat, '4096');
  f.noteImageSize('/home/me/secret/screenshot.png', 800, 600);
  f.noteImageSize('https://example.com/a.png?token=secret', 800, 600);
  f.noteMade(chat, [{ path: '/home/me/secret/report.pdf', name: 'report.pdf', folder: '', kind: 'pdf', size: 1, mtime: 1 }]);
  f.watchChat(chat);
  f.writeBrowserPreference(f.DIRP_LAST_KEY, '/home/me/secret');
  f.writeBrowserPreference(f.DIRP_HOME_KEY, '/home/me');
  storage.setItem(`narration-seen:${chat}`, '1');
  storage.setItem('omp-appearance', '{"theme":"dark"}');
  await Promise.resolve();
  const naming = () => Object.entries(storage).filter((entry) => /secret|\/home\/me/.test(entry.join())).map(([key]) => key);
  assert.equal(naming().length, 8, naming().join());

  // There is no database here to clear saved conversations from. The names go first, so they are gone all the same.
  await assert.rejects(f.controller.clearOfflineData(), /storage is unavailable/);
  assert.deepEqual(naming(), []);
  assert.equal(storage.getItem('omp-appearance'), '{"theme":"dark"}', 'how the phone looks is its own');
  // Nor does what is still in memory put it back.
  assert.deepEqual([f.getPinnedPaths().length, f.imageBox('/home/me/secret/screenshot.png', false), f.madeBefore(chat), f.watchedChat()], [0, undefined, undefined, null]);
  f.noteImageSize('other', 10, 10);
  f.noteMade('other', []);
  await Promise.resolve();
  assert.deepEqual(naming(), []);
});
