import test from 'node:test';
import assert from 'node:assert/strict';
import { pathOf, placeIn } from '../src/preview-agent/source.ts';

test('a file is named as somebody who works on the project would name it', () => {
  for (const [said, path] of [
    ['http://localhost:5173/src/Cart.tsx?t=1798789', 'src/Cart.tsx'],
    ['webpack-internal:///(app-pages-browser)/./src/Cart.tsx', 'src/Cart.tsx'],
    ['webpack://shop/./src/Cart.tsx', 'src/Cart.tsx'],
    ['turbopack:///[project]/app/orders/[id]/page.tsx', 'app/orders/[id]/page.tsx'],
    // A route group is a folder of the project, and no bundler's prefix.
    ['http://localhost:3000/app/(shop)/page.tsx', 'app/(shop)/page.tsx'],
    // What is on the disk keeps its whole path: the page cannot know which folder the chat is about.
    ['http://localhost:5173/@fs/home/ana/shared/Button.tsx', '/home/ana/shared/Button.tsx'],
    ['file:///home/ana/my%20shop/src/Cart.vue', '/home/ana/my shop/src/Cart.vue'],
    ['/home/ana/shop/src/Cart.jsx', '/home/ana/shop/src/Cart.jsx'],
    ['C:\\Users\\ana\\shop\\src\\Cart.jsx', 'C:/Users/ana/shop/src/Cart.jsx'],
    ['file:///C:/Users/ana/shop/src/Cart.tsx', 'C:/Users/ana/shop/src/Cart.tsx'],
  ]) assert.equal(pathOf(said), path);
  assert.equal(pathOf('file:///home/ana/shop/app/page.tsx', '/home/ana/shop/'), 'app/page.tsx');
});

test('a place in a compiled file leads back to the source, also through a map of maps', () => {
  // Line 1 is line 1 of page.tsx; line 2 is line 3 from its start, and line 8 from column 4.
  const page = { sources: ['page.tsx'], mappings: 'AAAA;AAEA,IAKA' };
  assert.deepEqual(placeIn(page, 1, 2), { source: 'page.tsx', line: 2 });
  assert.deepEqual(placeIn(page, 1, 9), { source: 'page.tsx', line: 7 });
  assert.equal(placeIn(page, 5, 0), null);
  const chunk = {
    sections: [
      { offset: { line: 3, column: 0 }, map: { sources: ['icon.ts'], mappings: 'AAAA' } },
      { offset: { line: 17, column: 2 }, map: page },
    ]
  };
  assert.deepEqual(placeIn(chunk, 3, 40), { source: 'icon.ts', line: 0 });
  assert.deepEqual(placeIn(chunk, 18, 9), { source: 'page.tsx', line: 7 });
  // Before the second map begins, on its own line.
  assert.equal(placeIn(chunk, 17, 1), null);
  assert.equal(placeIn(chunk, 0, 0), null);
});

test('a map says where its sources are, and what of the file is from none of them', () => {
  // From column 4 on it is the compiler's own, until column 8.
  const map = { sources: ['page.tsx'], mappings: 'AAAA,I,IAEA' };
  assert.deepEqual(placeIn(map, 0, 3), { source: 'page.tsx', line: 0 });
  assert.equal(placeIn(map, 0, 6), null);
  assert.deepEqual(placeIn(map, 0, 9), { source: 'page.tsx', line: 2 });
  for (const sourceRoot of ['../src', '../src/']) assert.equal(placeIn({ ...map, sourceRoot }, 0, 0).source, '../src/page.tsx');
  assert.equal(placeIn({ ...map, sourceRoot: '/shop', sources: ['webpack:///./page.tsx'] }, 0, 0).source, 'webpack:///./page.tsx');
});
