import test from 'node:test';
import assert from 'node:assert/strict';
import { commentText, commentWhere, drawnArea, markShape, nextCommentNumber, spotAt } from '../src/domain/result-comment.ts';

// Where a tap is on the picture, whatever the viewer has done to it. The boxes
// are what a browser reports for the element, zoom and pan included.
const close = (actual, expected, what) => {
  for (const key of Object.keys(expected)) assert.ok(Math.abs(actual[key] - expected[key]) < 1e-9, `${what}: ${key} is ${actual[key]}, not ${expected[key]}`);
};
const STAGE = { width: 390, height: 844 };
/** The viewer's own transform: fitted to the stage, zoomed by `s` about its centre, moved by `tx`, `ty`. */
const viewed = (natural, { s = 1, tx = 0, ty = 0 } = {}) => {
  const fit = Math.min(1, STAGE.width / natural.width, STAGE.height / natural.height) * s;
  const width = natural.width * fit, height = natural.height * fit;
  return { left: (STAGE.width - width) / 2 + tx, top: (STAGE.height - height) / 2 + ty, width, height };
};
const tapped = (natural, box, x, y) => spotAt(drawnArea(box, natural), { x, y });

test('a tap on a fitted picture is measured from the picture, not from the screen', () => {
  const picture = { width: 600, height: 900 };
  // 390 × 585, so 129.5 px of black above it.
  close(tapped(picture, viewed(picture), 195, 422), { x: 0.5, y: 0.5, width: 0, height: 0 }, 'centre');
  close(tapped(picture, viewed(picture), 39, 129.5 + 58.5), { x: 0.1, y: 0.1 }, 'near its corner');
  assert.equal(tapped(picture, viewed(picture), 195, 100), null, 'the black above it is not the picture');
});

test('zooming and moving the picture does not move what a tap means', () => {
  const picture = { width: 600, height: 900 };
  const wanted = { x: 0.62, y: 0.4 };
  for (const view of [{}, { s: 3 }, { s: 3, tx: -210, ty: 340 }, { s: 8, tx: 1100, ty: -1500 }]) {
    const box = viewed(picture, view);
    close(tapped(picture, box, box.left + wanted.x * box.width, box.top + wanted.y * box.height), wanted, JSON.stringify(view));
  }
  // The same place on the glass is another place on the picture once it is zoomed.
  close(tapped(picture, viewed(picture, { s: 3 }), 195 + 117, 422), { x: 0.6, y: 0.5 }, 'zoomed three times about its centre');
});

test('a picture centred in a larger element is not measured from the element', () => {
  const wide = { width: 1600, height: 400 };
  const box = { left: 10, top: 20, width: 400, height: 400 };
  assert.deepEqual(drawnArea(box, wide), { left: 10, top: 170, width: 400, height: 100 });
  close(tapped(wide, box, 110, 195), { x: 0.25, y: 0.25 }, 'inside the band it is drawn in');
  assert.equal(tapped(wide, box, 110, 100), null);
});

test('a drag is a box whichever way it goes, and stops at the edge', () => {
  const area = { left: 100, top: 100, width: 200, height: 400 };
  const box = { x: 0.25, y: 0.25, width: 0.5, height: 0.25 };
  close(spotAt(area, { x: 150, y: 200 }, { x: 250, y: 300 }), box, 'down to the right');
  close(spotAt(area, { x: 250, y: 300 }, { x: 150, y: 200 }), box, 'up to the left');
  close(spotAt(area, { x: 250, y: 400 }, { x: 900, y: 900 }), { x: 0.75, y: 0.75, width: 0.25, height: 0.25 }, 'past the corner');
  assert.equal(spotAt(area, { x: 50, y: 200 }, { x: 250, y: 300 }), null, 'one that began outside');
});

test('a PDF page is marked in the same place at every size it is drawn', () => {
  // A4: 595 × 842 points; shown from a 3,600 px drawing, sent at 1,600 px.
  const shown = { width: 2544, height: 3600 }, sent = { width: 1131, height: 1600 };
  const box = viewed(shown, { s: 2, tx: 40, ty: -90 });
  const spot = tapped(shown, box, box.left + box.width * (300 / 595), box.top + box.height * (442 / 842));
  close(markShape(spot, sent).ring, { x: 1131 * (300 / 595), y: 1600 * (442 / 842) }, 'on the page that is sent');
});

test('the number stays inside the picture and off the spot, wherever the spot is', () => {
  const size = { width: 1080, height: 1600 };
  for (const x of [0, 0.02, 0.5, 0.98, 1]) for (const y of [0, 0.02, 0.5, 0.98, 1]) {
    const { ring, label } = markShape({ x, y, width: 0, height: 0 }, size);
    assert.ok(label.x >= label.radius && label.x <= size.width - label.radius && label.y >= label.radius && label.y <= size.height - label.radius, `inside at ${x}, ${y}`);
    assert.ok(Math.hypot(label.x - ring.x, label.y - ring.y) > label.radius, `beside the spot at ${x}, ${y}`);
  }
});

const file = { session: '/s.jsonl', key: 'out/shot.png', path: 'out/shot.png', name: 'shot.png' };
const text = (subject, place, note = ' Too dark.\n', number = 2) => commentText({ number, subject: { ...file, ...subject }, place, note });

test('what the agent reads about a picture and a page', () => {
  const spot = { x: 0.62, y: 0.4, width: 0, height: 0 };
  assert.equal(text({ exact: true }, { kind: 'spot', spot, pixels: { width: 600, height: 900 } }),
    'Comment 2 on `out/shot.png`, at 62% from the left and 40% from the top (x 372, y 360 of 600 × 900 px), marked 2 in the attached picture:\nToo dark.');
  assert.equal(text({ path: '/tmp/odd`name.pdf', page: 3 }, { kind: 'spot', spot: { x: 0.1, y: 0.2, width: 0.3, height: 0.15 } }),
    'Comment 2 on `` /tmp/odd`name.pdf ``, page 3, at 10% to 40% from the left and 20% to 35% from the top, marked 2 in the attached picture of that page:\nToo dark.');
  assert.match(text({ path: null, name: 'Login screen' }, { kind: 'spot', spot }), /^Comment 2 on the picture “Login screen” in this chat, at 62%/);
  assert.match(text({ path: null, name: '' }, { kind: 'spot', spot }), /^Comment 2 on a picture in this chat, at 62%/);
  assert.match(text({ part: 'Chart' }, { kind: 'spot', spot }), /^Comment 2 on the picture “Chart” in `out\/shot\.png`, at 62%/);
});

test('what the agent reads about a cell and a paragraph', () => {
  const book = { path: 'out/figures.xlsx', name: 'figures.xlsx' };
  const cell = (place) => text(book, { kind: 'cell', sheet: 'Totals', cell: 'B7', value: '', ...place }).split('\n')[0];
  assert.equal(cell({ value: '1,204' }), 'Comment 2 on `out/figures.xlsx`, sheet “Totals”, cell B7, which shows “1,204”:');
  assert.equal(cell({}), 'Comment 2 on `out/figures.xlsx`, sheet “Totals”, cell B7, which is empty:');
  assert.equal(cell({ value: '=SUM(B1:B6)', formula: true }), 'Comment 2 on `out/figures.xlsx`, sheet “Totals”, cell B7, which holds =SUM(B1:B6) with no saved result:');
  assert.equal(cell({ sheet: undefined, value: `two\nlines ${'x'.repeat(400)}` }), `Comment 2 on \`out/figures.xlsx\`, cell B7, which shows “two lines ${'x'.repeat(150)}…”:`);
  assert.equal(text({}, { kind: 'passage', text: 'The berth\n closes in March.' }), 'Comment 2 on `out/shot.png`, at “The berth closes in March.”:\nToo dark.');
  assert.equal(commentWhere({ subject: { ...file, ...book }, place: { kind: 'cell', sheet: 'Totals', cell: 'B7', value: '' } }), 'figures.xlsx, Totals B7');
  assert.equal(commentWhere({ subject: { ...file, name: 'report.pdf', page: 3 }, place: { kind: 'passage', text: '' } }), 'report.pdf, page 3');
});

test('the next number counts comments that are only text now, and no one else’s words', () => {
  assert.equal(nextCommentNumber('Please look.'), 1);
  const spot = { x: 0, y: 0, width: 0, height: 0 };
  assert.equal(nextCommentNumber(`Please look.\n\n${text({}, { kind: 'spot', spot }, 'a', 4)}\n\n${text({}, { kind: 'spot', spot }, 'b', 2)}`), 5);
  assert.equal(nextCommentNumber('See Comment 9 on the plan.'), 1);
});
