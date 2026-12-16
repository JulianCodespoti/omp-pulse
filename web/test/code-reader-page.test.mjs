import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));

const code = await bundleDomFixture(`
  import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { CodeReaderPage } from ${JSON.stringify(resolve(root, 'web/src/app/parts/CodeReaderPage.tsx'))};
  import { TranscriptActionsContext } from ${JSON.stringify(resolve(root, 'web/src/app/parts/TurnNotices.tsx'))};
  window.fixture = { act, h, createRoot, CodeReaderPage, TranscriptActionsContext };
`, [{
  name: 'notice-sink',
  resolveId: id => id === '@/app/Notices' || id === '../Notices' ? '\0notices' : null,
  load: id => id === '\0notices' ? 'export const showToast = () => {};' : null,
}]);

async function mountReader(t, props, actions = null) {
  const dom = createDomFixture(code);
  const w = dom.window;
  const { act, h, createRoot, CodeReaderPage } = w.fixture;
  const copies = [];
  let openState = true;
  Object.defineProperty(w.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => copies.push(text) },
  });
  const reactRoot = createRoot(w.document.getElementById('root'));
  const render = (nextOpen = openState) => {
    openState = nextOpen;
    reactRoot.render(
      h(w.fixture.TranscriptActionsContext.Provider, { value: actions }, h(CodeReaderPage, {
        ...props,
        open: openState,
        onOpenChange: next => {
          openState = next;
          render(next);
        },
      })),
    );
  };
  await act(async () => render(true));
  t.after(async () => {
    try {
      await act(async () => reactRoot.unmount());
      assert.deepEqual(dom.blocked, []);
    } finally {
      dom.close();
    }
  });
  return {
    w,
    act,
    copies,
    isOpen: () => openState,
    q: sel => w.document.querySelector(sel),
    qa: sel => [...w.document.querySelectorAll(sel)],
  };
}

test('CodeReaderPage text mode renders numbered lines, Wrap pill, Copy, and Find cycling', async t => {
  const text = 'alpha line\nbeta alpha target\ngamma line\nfinal alpha match\n';
  const f = await mountReader(t, {
    mode: 'text',
    title: '$ rg alpha',
    command: 'rg alpha',
    text,
  });

  assert.equal(f.q('[data-testid="code-reader-title"]').textContent, '$ rg alpha');
  assert.equal(f.qa('[data-testid="reader-line"]').length, 4);

  // Wrap pill toggles aria-pressed cleanly.
  const wrapBtn = f.q('[data-testid="code-reader-wrap"]');
  const initialWrap = wrapBtn.getAttribute('aria-pressed');
  await f.act(async () => wrapBtn.click());
  assert.notEqual(wrapBtn.getAttribute('aria-pressed'), initialWrap);

  // Copy copies full original text.
  await f.act(async () => f.q('button[aria-label="Copy output"]').click());
  assert.deepEqual(f.copies, [text]);

  // Open Find bar, search "alpha", cycle matches 1/3 -> 2/3 -> 3/3 -> 1/3.
  await f.act(async () => f.q('[data-testid="code-reader-find-toggle"]').click());
  const input = f.q('[data-testid="code-reader-find-input"]');
  assert.ok(input, 'Find bar opens');

  const nativeSetter = Object.getOwnPropertyDescriptor(f.w.HTMLInputElement.prototype, 'value').set;
  await f.act(async () => {
    nativeSetter.call(input, 'alpha');
    input.dispatchEvent(new f.w.Event('input', { bubbles: true }));
  });

  // Note: command header `$ rg alpha` also matches `alpha`, giving 4 matches total.
  assert.equal(f.q('[data-testid="code-reader-find-count"]').textContent, '1/4');
  assert.equal(f.qa('mark[data-find-hit]').length, 4);
  assert.equal(f.q('mark[data-current-match="true"]').getAttribute('data-find-hit'), '0');

  await f.act(async () => f.q('[data-testid="code-reader-find-next"]').click());
  assert.equal(f.q('[data-testid="code-reader-find-count"]').textContent, '2/4');
  assert.equal(f.q('mark[data-current-match="true"]').getAttribute('data-find-hit'), '1');

  await f.act(async () => f.q('[data-testid="code-reader-find-prev"]').click());
  assert.equal(f.q('[data-testid="code-reader-find-count"]').textContent, '1/4');

  // Escape closes Find first, keeping reader open; second Escape closes reader.
  await f.act(async () => {
    f.w.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  assert.equal(f.q('[data-testid="code-reader-find-bar"]'), null, 'first Escape closes Find bar');
  assert.equal(f.isOpen(), true, 'reader stays open after closing Find bar');

  await f.act(async () => {
    f.w.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  assert.equal(f.isOpen(), false, 'second Escape closes CodeReaderPage');
});

test('CodeReaderPage diff mode shows +N -M counts, 2px inset gutter bars, and Done button closes it', async t => {
  const patch = '@@ -1,2 +1,2 @@\n-const oldName = 1;\n+const newName = 2;\n context();\n';
  const f = await mountReader(t, {
    mode: 'diff',
    title: 'src/app.ts',
    text: patch,
  });

  const dialog = f.q('[data-testid="code-reader-page"]');
  assert.ok(dialog);
  assert.match(dialog.textContent, /\+1 −1/);
  const diffLines = f.qa('[data-testid="diff-line"]');
  assert.deepEqual(diffLines.map(el => el.dataset.kind), ['hunk', 'del', 'add', 'context']);
  // 2px inset gutter bars on removed and added lines.
  assert.match(diffLines[1].firstElementChild.className, /shadow-\[inset_2px_0_0_var\(--danger\)\]/);
  assert.match(diffLines[2].firstElementChild.className, /shadow-\[inset_2px_0_0_var\(--success\)\]/);

  await f.act(async () => f.q('[data-testid="code-reader-done"]').click());
  assert.equal(f.isOpen(), false);
  assert.equal(f.q('[data-testid="code-reader-page"]'), null);
});

test('change navigation crosses files, wraps, and quotes only the selected recorded hunk', async t => {
  const patch = '@@ -1 +1 @@\n-old\n+new\n@@ -50,2 +50,2 @@\n same\n-before\n+after';
  const files = [
    { path: 'src/asset.txt', added: 2, removed: 2, patch },
    { path: 'test/asset.txt', added: 1, removed: 1, patch: '@@ -3 +3 @@\n-last\n+first' },
  ];
  const calls = [];
  const f = await mountReader(t, { mode: 'diff', title: 'Edited 2 files', files }, {
    quote(text, source) { calls.push({ text, source }); return calls.length === 2; },
  });
  const nav = () => f.q('[data-testid="change-nav"]').textContent;
  const step = direction => f.act(async () => f.q(`button[aria-label="${direction} change"]`).click());
  assert.match(nav(), /src\/asset.txtChange 1 of 3/);
  await step('Previous');
  assert.match(nav(), /test\/asset.txtChange 3 of 3/);
  await step('Next');
  await step('Next');
  assert.match(nav(), /src\/asset.txtChange 2 of 3/);
  assert.equal(f.qa('[aria-current="step"]').length, 1);
  const quote = () => f.act(async () => f.q('[aria-current="step"] button').click());
  await quote();
  assert.equal(f.isOpen(), true, 'a refused placement leaves the reader open');
  assert.deepEqual(calls, [{ source: 'change', text: 'src/asset.txt\n@@ -50,2 +50,2 @@\n same\n-before\n+after' }]);
  await quote();
  assert.equal(f.isOpen(), false);
});

test('standalone diffs do not offer to quote an invented file or target a background chat', async t => {
  const f = await mountReader(t, { mode: 'diff', title: 'Changes', text: '@@ -1 +1 @@\n-a\n+b' });
  assert.equal(f.q('[data-testid="quote-change"]'), null);
  assert.equal(f.q('[data-testid="change-nav"]'), null);
});

test('quoting keeps a no-newline marker verbatim and omits the next Git header', async t => {
  const hunk = '@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file';
  const header = 'diff --git a/item b/item\n--- a/item\n+++ b/item';
  const patch = `${header}\n${hunk}\n${header}\n@@ -2 +2 @@\n-keep\n+other\n`;
  let quoted;
  const f = await mountReader(t, {
    title: 'Edited 1 file', mode: 'diff', files: [{ path: 'item', patch, added: 2, removed: 2 }],
  }, { quote(text) { quoted = text; return true; } });
  await f.act(async () => f.q('[data-testid="quote-change"]').click());
  assert.equal(quoted, `item\n${hunk}`);
});
