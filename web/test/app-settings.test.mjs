import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const src = (path) => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import { answerAppSettings } from ${src('platform/app-settings.ts')};
import { getAppearance } from ${src('platform/appearance.ts')};
window.fixture = { answerAppSettings, getAppearance };
`);

/** The app on a phone: its shell keeps what it rings for. */
function phone(t, prefs) {
  const dom = createDomFixture(code), w = dom.window;
  t.after(() => dom.close());
  const look = (visibilityState) => Object.defineProperty(w.document, 'visibilityState', { configurable: true, value: visibilityState });
  look('visible');
  if (prefs) {
    w.Capacitor = { Plugins: { OmpNotify: {
      getNotificationPrefs: async () => prefs,
      setNotificationPrefs: async (changes) => Object.assign(prefs, changes),
    } } };
  }
  const ask = async (set) => {
    const answer = await w.fixture.answerAppSettings({ type: 'app_settings', id: 7, set });
    return { ...answer, of: (key) => answer.settings.find((setting) => setting.key === key) };
  };
  return { w, look, ask };
}

test('the app on screen says what it is set to, with the choices, and changes it', async (t) => {
  const { w, look, ask } = phone(t);
  const { id, of, settings } = await ask();
  assert.equal(id, 7);
  assert.deepEqual([of('app.textSize').value, of('app.textSize').kind, [...of('app.textSize').choices]], ['default', 'enum', ['small', 'default', 'large', 'larger']]);
  assert.equal(of('app.haptics').kind, 'boolean');
  assert.ok(!settings.some(({ key }) => key.startsWith('app.notify.')), 'a browser keeps none of these');

  assert.equal((await ask({ key: 'app.background', value: 'light' })).of('app.background').value, 'light');
  assert.equal(w.fixture.getAppearance().background, 'light');
  assert.equal((await ask({ key: 'app.background', value: null })).of('app.background').value, 'black');
  assert.equal((await ask({ key: 'app.performance', value: 'saver' })).of('app.performance').value, 'saver');
  assert.match((await ask({ key: 'app.nothing', value: 'x' })).error, /no setting "nothing"/);
  // Another device may have the app open too, and nobody looks at that one.
  look('hidden');
  assert.equal(await w.fixture.answerAppSettings({ id: 8 }), null);
});

test('a phone also says what it rings for, with times that people say', async (t) => {
  const prefs = { enabled: true, agentEnd: true, needsInput: true, alerts: true, quietEnabled: false, quietStart: 1320, quietEnd: 425, background: true };
  const { ask } = phone(t, prefs);
  const { of } = await ask();
  assert.deepEqual([of('app.notify.quietStart').value, of('app.notify.quietEnd').value, of('app.notify.agentEnd').value], ['22:00', '07:05', true]);
  assert.equal((await ask({ key: 'app.notify.quietStart', value: '23:30' })).error, '');
  assert.equal(prefs.quietStart, 1410);
  await ask({ key: 'app.notify.agentEnd', value: false });
  assert.equal(prefs.agentEnd, false);
  assert.match((await ask({ key: 'app.notify.quietEnd', value: 'late' })).error, /time of day/);
  assert.equal(prefs.quietEnd, 425);
});
