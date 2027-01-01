import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
  import { act, createElement as h } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { useKeyboardInset, useKeyboardActive } from ${JSON.stringify(resolve(root, 'web/src/app/hooks/use-keyboard-inset.ts'))};
  function Host() {
    useKeyboardInset();
    const hideTabs = useKeyboardActive();
    window.renders.push(hideTabs);
    return h('nav', { hidden: hideTabs });
  }
  window.renders = [];
  window.act = act;
  window.view = createRoot(document.getElementById('root'));
  window.mount = () => window.view.render(h(Host));
`);

async function keyboard(t) {
  const dom = createDomFixture(code);
  const w = dom.window;
  const editor = w.document.createElement('textarea');
  editor.dataset.composerInput = '';
  const other = w.document.createElement('textarea');
  w.document.body.append(editor, other);
  const frame = async () => w.act(async () => new Promise(done => w.requestAnimationFrame(done)));
  t.after(async () => {
    try {
      await w.act(async () => w.view.unmount());
      assert.equal(w.document.documentElement.style.getPropertyValue('--kb'), '');
    } finally { dom.close(); }
  });
  return { w, editor, other, frame, hidden: () => w.document.querySelector('nav').hidden };
}

test('already focused, blurred and unrelated fields work without visualViewport', async t => {
  const { w, editor, other, frame, hidden } = await keyboard(t);
  editor.focus();
  await w.act(w.mount);
  assert.equal(hidden(), true);
  other.focus(); await frame();
  assert.equal(hidden(), false);
  editor.focus(); await frame();
  assert.equal(hidden(), true);
  editor.blur(); await frame();
  assert.equal(hidden(), false);
});

test('Android Back between paints restores the full layout without stealing focus', async t => {
  const { w, editor, frame, hidden } = await keyboard(t);
  await w.act(w.mount);
  editor.focus(); await frame();
  assert.equal(hidden(), true);
  const height = w.innerHeight;
  w.innerHeight = height - 350;
  w.dispatchEvent(new w.Event('resize'));
  w.innerHeight = height;
  w.dispatchEvent(new w.Event('resize'));
  await frame();
  assert.equal(hidden(), false);
  assert.ok(w.document.activeElement === editor);
  editor.click(); await frame();
  assert.equal(hidden(), true);
});

test('fractional viewport noise never activates compact mode and overlay animation does not re-render the app per pixel', async t => {
  const { w, editor, frame, hidden } = await keyboard(t);
  const vv = Object.assign(new w.EventTarget(), { height: w.innerHeight, offsetTop: 0, scale: 1 });
  Object.defineProperty(w, 'visualViewport', { value: vv });
  const resize = async (gap, top) => {
    vv.height = w.innerHeight - gap - top;
    vv.offsetTop = top;
    vv.dispatchEvent(new w.Event('resize'));
    vv.dispatchEvent(new w.Event('scroll'));
    await frame();
  };
  await w.act(w.mount);
  for (const gap of [-1, 0.1, 0, 0.5, 0.99, 1]) {
    await resize(gap, 0);
    assert.equal(hidden(), false);
  }
  editor.focus(); await frame();
  assert.equal(hidden(), true);
  const renders = w.renders.length;
  for (const gap of [120, 180, 240, 275, 310]) {
    await resize(gap + 0.3, 25);
    assert.equal(w.document.documentElement.style.getPropertyValue('--kb'), `${gap}px`);
  }
  assert.equal(w.renders.length, renders);
});

test('a sheet borrows the editor while the keyboard catches up in each direction', async t => {
  const { w, editor, other, frame, hidden } = await keyboard(t);
  const panel = w.document.createElement('div');
  panel.dataset.sheetPanel = '';
  panel.tabIndex = -1;
  w.document.body.append(panel);
  const height = w.innerHeight;
  const resize = async h => {
    w.innerHeight = h;
    w.dispatchEvent(new w.Event('resize'));
    await frame();
  };
  await w.act(w.mount);
  editor.focus(); await frame();
  await resize(height - 336);
  panel.focus(); await frame();
  assert.equal(hidden(), true, 'do not raise the draft on blur');
  await resize(height);
  assert.equal(hidden(), false);
  panel.blur(); await frame(); // During the closing animation focus rests on the body.
  editor.focus(); await frame();
  assert.equal(hidden(), false, 'do not lower the draft before the keyboard comes back');
  await resize(height - 336);
  assert.equal(hidden(), true);
  await resize(height);
  assert.equal(hidden(), false);
  other.focus(); await frame();
  editor.focus(); await frame();
  assert.equal(hidden(), true, 'a new edit still claims its space immediately');
});

test('a sheet returning to a different editor does not pass on the old keyboard height', async t => {
  const { w, editor, other, frame, hidden } = await keyboard(t);
  other.dataset.composerInput = '';
  const panel = w.document.createElement('button');
  panel.dataset.sheetPanel = '';
  w.document.body.append(panel);
  await w.act(w.mount);
  editor.focus(); await frame();
  w.innerHeight -= 336;
  w.dispatchEvent(new w.Event('resize'));
  await frame();
  panel.focus(); await frame();
  w.innerHeight += 336;
  w.dispatchEvent(new w.Event('resize'));
  await frame();
  editor.remove();
  other.focus(); await frame();
  assert.equal(hidden(), true);
});
