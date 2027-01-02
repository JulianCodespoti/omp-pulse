import test from 'node:test';
import assert from 'node:assert/strict';
import { captureScreen } from '../src/platform/native-shell.ts';

const screen = { left: 0, top: 0, width: 390, height: 760 };

/** Android's side: what it says each time it is asked for the picture. */
function phone(t, says) {
  const asked = [];
  globalThis.window = { OmpNative: { captureScreen: () => 'one', takeCapture: (id) => { asked.push(id); return says(asked.length); } } };
  t.after(() => { delete globalThis.window; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  return {
    asked,
    async pass(ms) {
      for (; ms > 0; ms -= 100) { now += 100; t.mock.timers.tick(100); await new Promise(setImmediate); }
    },
  };
}

test('a phone that is slow with a picture still hands it over', async (t) => {
  const slow = phone(t, (time) => (time < 30 ? '' : 'data:image/png;base64,aGk='));
  const picture = captureScreen(screen);
  await slow.pass(3_000);
  assert.equal(await (await picture).text(), 'hi');
  assert.equal(slow.asked.length, 30);
});

test('a picture that is not to come is not waited for', async (t) => {
  const refusing = phone(t, () => null);
  const refused = captureScreen(screen);
  await refusing.pass(100);
  assert.equal(await refused, null);
  assert.equal(refusing.asked.length, 1);
});

test('nor is one that never gets ready waited for all day', async (t) => {
  const stuck = phone(t, () => '');
  const never = captureScreen(screen);
  await stuck.pass(20_000);
  assert.equal(await never, null);
  assert.ok(stuck.asked.length <= 100);
});
