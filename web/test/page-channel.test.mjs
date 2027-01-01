import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// Pulse's side of the talk with a previewed page, and a page that says whatever it likes.
const code = await bundleDomFixture(`
import {PageChannel} from ${JSON.stringify(resolve(root, 'web/src/app/review/page-channel.ts'))};
window.ImageBitmap=class{constructor(width,height){Object.assign(this,{width,height,closed:false})}close(){this.closed=true}};
window.connect=()=>{const told=[],heard=[];const contentWindow={postMessage:(message)=>told.push(message)};
 const channel=new PageChannel({contentWindow},'http://localhost:41407',(news)=>heard.push(news));
 const says=(data,origin='http://localhost:41407')=>{const event=new MessageEvent('message',{data,origin});Object.defineProperty(event,'source',{value:contentWindow});window.dispatchEvent(event)};
 return{channel,told,heard,says,picture:(width,height)=>new ImageBitmap(width,height)}};
`);

function connect(t) {
  const dom = createDomFixture(code);
  t.after(() => dom.close());
  return dom.window.connect();
}
const plain = (value) => JSON.parse(JSON.stringify(value));

test('a page that leads on by itself is brought to a place once more, and then left where it is', async (t) => {
  const { channel, told, says } = connect(t);
  const going = channel.go('/old', { x: 0, y: 200 }, 390);
  says({ pulse: 'hello', path: '/new' });
  says({ pulse: 'hello', path: '/new' });
  assert.deepEqual(plain(told.map(({ path, there }) => [path, there])), [['/old', false], ['/old', false], ['/old', true]]);
  says({ pulse: 'done', id: told[0].id });
  assert.equal(await going, true);
  says({ pulse: 'hello', path: '/new' });
  assert.equal(told.length, 3, 'it has arrived');
});

test('the page that was asked for is not loaded again', async (t) => {
  const { channel, told, says } = connect(t);
  void channel.go('/pricing', { x: 0, y: 0 }, 390);
  says({ pulse: 'hello', path: '/pricing' });
  assert.equal(told[1].there, true);
});

test('pictures that nobody waits for are let go of, and so is one of a size that no screen has', async (t) => {
  const { channel, told, says, picture } = connect(t);
  const [early, wrong, huge, good] = [picture(390, 760), picture(390, 760), picture(40_000, 40_000), picture(780, 1520)];
  says({ pulse: 'captured', id: 7, picture: early });
  const veil = channel.veil(true);
  says({ pulse: 'captured', id: told[0].id, picture: wrong });
  says({ pulse: 'done', id: told[0].id });
  await veil;
  const none = channel.capture();
  says({ pulse: 'captured', id: told[1].id, picture: huge });
  assert.equal(await none, null);
  const taken = channel.capture();
  says({ pulse: 'captured', id: told[2].id, picture: good });
  assert.ok(await taken === good);
  assert.deepEqual([early, wrong, huge, good].map(({ closed }) => closed), [true, true, true, false]);
});

test('a preview that is closed leaves nobody waiting for its page', async (t) => {
  const { channel } = connect(t);
  const asked = [channel.capture(), channel.go('/', { x: 0, y: 0 }, 390), channel.veil(false)];
  channel.close();
  assert.deepEqual(await Promise.all(asked), [null, false, undefined]);
});

test('a selector arrives as it was made, or not at all', (t) => {
  const { heard, says } = connect(t);
  const say = (selector) => says({ pulse: 'picked', pick: { id: 1, element: { selector, label: 'button\n  “Add  a bag”' } } });
  say('button[aria-label="Two  spaces"]');
  say(`main > ${'div > '.repeat(300)}p`);
  says({ pulse: 'picked', pick: { id: 2, element: { selector: 'p' } } }, 'http://elsewhere.test');
  assert.deepEqual(plain(heard.map(({ pick }) => pick.element.selector)), ['button[aria-label="Two  spaces"]', '']);
  assert.equal(heard[0].pick.element.label, 'button “Add a bag”');
});
