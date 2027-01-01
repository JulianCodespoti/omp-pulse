import test from 'node:test';
import assert from 'node:assert/strict';
import { commentsOnPage, liftFor, pageAddress, partAround, pinOn } from '../src/domain/page-review.ts';
import { commentText } from '../src/domain/result-comment.ts';

const shop = { kind: 'port', port: 5173, path: '/pricing', label: 'localhost:5173/pricing' };
const report = { kind: 'file', path: '/tmp/out/My%20report.html', label: 'My report.html' };

test('a page is named as the computer knows it, not as the preview does', () => {
  assert.deepEqual(pageAddress(shop, '/pricing?plan=2#team', '/pricing'), { url: 'http://localhost:5173/pricing?plan=2', path: null, name: 'localhost:5173/pricing?plan=2' });
  // A hash router's route is a page; an anchor is a place on one.
  assert.equal(pageAddress(shop, '/#/orders/43', '/').url, 'http://localhost:5173/#/orders/43');
  // A server that signs people in took the page over, over TLS and on another port.
  assert.equal(pageAddress(shop, '/login', '/', 'https://localhost:8443').url, 'https://localhost:8443/login');
});

test('an HTML file and the pages beside it keep their place on the computer', () => {
  const first = '/p/tok3n/out/My%20report.html';
  assert.deepEqual(pageAddress(report, first, first), { url: null, path: '/tmp/out/My report.html', name: 'My report.html' });
  assert.deepEqual(pageAddress(report, '/p/tok3n/out/pages/two.html?x=1#end', first), { url: null, path: '/tmp/out/pages/two.html', name: 'two.html' });
  // The preview serves the whole project, and a page may lead up in it.
  const nested = { kind: 'file', path: 'docs/out/index.html', label: 'index.html' };
  for (const [shown, path] of [
    ['docs/index.html', 'docs/index.html'], ['docs/out/deep/a.html', 'docs/out/deep/a.html'], ['notes.html', 'notes.html'], ['site/out/b.html', 'site/out/b.html'],
  ]) assert.equal(pageAddress(nested, `/p/other/${shown}`, '/p/tok3n/docs/out/index.html').path, path);
  const windows = { kind: 'file', path: 'C:\\shop\\out\\index.html', label: 'index.html' };
  assert.equal(pageAddress(windows, '/p/tok3n/notes.html', '/p/tok3n/out/index.html').path, 'C:\\shop\\notes.html');
  // The chat named the file from inside the project, and so that is all that is known of the folder above.
  assert.equal(pageAddress({ ...nested, path: 'index.html' }, '/p/tok3n/notes.html', '/p/tok3n/out/index.html').path, '../notes.html');
  // A name that is no escape sequence is the name.
  assert.equal(pageAddress(report, '/p/tok3n/out/100%.html', first).name, '100%.html');
});

const on = (url, over = {}) => ({
  number: 1, note: 'Make it taller',
  subject: { session: '/s', key: 'page:1', path: null, name: 'localhost:5173/pricing' },
  place: {
    kind: 'spot', spot: { x: 0, y: 0, width: 1, height: 1 },
    of: {
      kind: 'page', url, viewport: { width: 390, height: 760 }, scroll: { x: 0, y: 0 }, box: { left: 24, top: 300.4, width: 120, height: 44 }, at: { x: 84, y: 322 }, drawn: false,
      element: { selector: '[data-testid="add-bag"]', label: 'button “Add a bag”', component: 'Hero', source: 'src/Hero.tsx:17' }, ...over,
    },
  },
});

test('pins are those of the page that is open', () => {
  const comments = [on('http://localhost:5173/pricing'), on('http://localhost:5173/'), on(null),
  { ...on(''), place: { kind: 'spot', spot: { x: 0, y: 0, width: 0, height: 0 } } }, { ...on(''), place: { kind: 'cell', cell: 'A1', value: '' } }];
  assert.deepEqual(commentsOnPage(comments, pageAddress(shop, '/pricing#team', '/')), [comments[0]]);
});

test('what omp reads says which element, where its source is and how the page was seen', () => {
  assert.equal(commentText({ ...on('http://localhost:5173/pricing', { scroll: { x: 0, y: 640 } }), picture: 'p' }),
    'Comment 1 on the page `http://localhost:5173/pricing`, at the button “Add a bag” (`[data-testid="add-bag"]`, component Hero, `src/Hero.tsx:17`), '
    + '120 × 44 px at x 24, y 300 of the 390 × 760 px viewport, scrolled down 640 px, marked 1 in the attached picture:\nMake it taller');
  // One that no selector was found for is still known by its words.
  const nameless = on('http://localhost:5173/pricing', { element: { selector: '', label: 'text “Three bags”' } });
  assert.match(commentText(nameless), /, at the text “Three bags”, 120 × 44 px at x 24/);
  // A page that could not be drawn has no picture to point at.
  assert.match(commentText(on('http://localhost:5173/pricing', { drawn: true })), /^Comment 1 on the page `\S+`, at an area of 120 × 44 px at x 24, y 300 of the 390 × 760 px viewport, in the button “Add a bag” \(.+\):\n/);
});

test('the picture shows what is around the element and stays inside the screen', () => {
  const viewport = { width: 390, height: 760 };
  const inside = (part) => part.left >= 0 && part.top >= 0 && part.left + part.width <= viewport.width && part.top + part.height <= viewport.height;
  const holds = (part, box) => part.left <= box.left && part.top <= box.top && part.left + part.width >= box.left + box.width && part.top + part.height >= box.top + box.height;
  for (const box of [{ left: 0, top: 0, width: 20, height: 20 }, { left: 360, top: 730, width: 30, height: 30 }, { left: 0, top: 0, width: 390, height: 760 }, { left: 150, top: 400, width: 90, height: 40 }]) {
    const part = partAround(box, viewport);
    assert.ok(inside(part) && holds(part, box), JSON.stringify({ box, part }));
    assert.ok(part.width >= 300 && part.height >= 200, 'enough to see where it is');
  }
  // Longer than the screen: what can be seen of it.
  const tall = partAround({ left: 20, top: -900, width: 350, height: 3000 }, viewport);
  assert.ok(inside(tall) && tall.height === viewport.height);
});

test('what is written about stays above the words', () => {
  const button = { box: { left: 24, top: 640, width: 120, height: 44 }, at: { x: 80, y: 660 } };
  assert.equal(liftFor(button, 1, 800), 0, 'it is in sight already');
  assert.equal(liftFor(button, 1, 400), 300, 'its lower edge and a margin are just above them');
  // A section taller than what is left keeps the tapped point in the middle.
  assert.equal(liftFor({ box: { left: 0, top: 0, width: 390, height: 2000 }, at: { x: 80, y: 600 } }, 1, 400), 400);
  // At desktop width the page is drawn smaller than it is laid out.
  assert.equal(liftFor({ box: { left: 0, top: 1600, width: 100, height: 100 }, at: { x: 50, y: 1650 } }, 0.25, 300), 141);
});

test('a pin stands where the finger was, but beside what it would cover', () => {
  const section = { left: 100, top: 100, width: 400, height: 200 };
  assert.deepEqual(pinOn(section, { x: 200, y: 150 }), { x: 0.25, y: 0.25 });
  // The browser's answer for a wrapped link can lie outside its box.
  assert.deepEqual(pinOn(section, { x: 560, y: 95 }), { x: 1, y: 0 });
  assert.deepEqual(pinOn({ left: 24, top: 300, width: 120, height: 48 }, { x: 84, y: 322 }), { x: 0.95, y: 0.125 });
});
