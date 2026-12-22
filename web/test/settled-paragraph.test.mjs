import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// Count parser mounts, not elapsed time. Inline punctuation, paths and streaming
// all need the rich renderer, even when the first few characters look plain.
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
  import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { MessageResponse } from ${JSON.stringify(resolve(root,'web/src/components/ai-elements/message.tsx'))};
  import { MagicKeywordProvider } from ${JSON.stringify(resolve(root,'web/src/app/parts/MagicKeywordText.tsx'))};
  window.fixture = {act, mount() {
    const r = createRoot(document.getElementById('root'));
    return {unmount: () => r.unmount(), draw: (text, live) => r.render(
      h(MagicKeywordProvider, {text, keywords: null}, h(MessageResponse, {isAnimating: live}, text)))};
  }};
`, [{
  name: 'parser-probe',
  resolveId(id) { if (id === '@/components/markdown') return '\0parser'; },
  load(id) { if (id === '\0parser') return 'export const Markdown = () => "rich layer"'; },
}]);

test('only settled, single plain paragraphs skip the parser', async t => {
  const dom = createDomFixture(code), { fixture, document } = dom.window;
  const view = fixture.mount();
  t.after(async () => { await fixture.act(async () => view.unmount()); dom.close(); });
  const draw = async (text, live = false) => {
    await fixture.act(async () => view.draw(text, live));
    return document.getElementById('root').textContent;
  };
  const text = 'I found 3 problems. The first is fixed!';
  assert.equal(await draw(text), text);
  assert.equal(document.querySelector('.md-body p').textContent, text);
  for (const sample of ['1. numbered', '1) point', '    code', 'two\nlines', 'www.example.org', 'a@b.com', 'https://example.org', 'x &amp; y', '`code`', 'src/ui.ts', '$$x$$', '~~old~~', '[link](path)', '**bold**', '# title', '+ item', 'a\\*', '<b>bold</b>']) {
    assert.equal(await draw(sample), 'rich layer', sample);
  }
  assert.equal(await draw(text, true), 'rich layer');
  assert.equal(await draw(text), text);
});
