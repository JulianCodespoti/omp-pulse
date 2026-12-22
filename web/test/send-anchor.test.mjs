import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { layOut, touch } from './support/transcript-layout.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
 import {createElement as h,act,useState} from ${JSON.stringify(require.resolve('react'))};
 import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
 import {TranscriptViewportRoot,TranscriptViewportContent,useTranscriptViewport} from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/transcript-viewport.tsx'))};
 import {SendAnchor} from ${JSON.stringify(resolve(root, 'web/src/app/chat/SendAnchor.tsx'))};
 import {setAppearance} from ${JSON.stringify(resolve(root, 'web/src/platform/appearance.ts'))};
 let viewport,change;
 function Probe(){viewport=useTranscriptViewport();return null}
 function Chat({sentId}){const [state,set]=useState({sentId,reply:0});change=set;
  return h(TranscriptViewportRoot,{streaming:true},h(TranscriptViewportContent,{scrollClassName:'chat-scroll'},
   h('div',{'data-h':2000}),
   state.sentId?h('div',{'data-user-turn':'','data-h':60}):null,
   state.reply?h('div',{'data-h':state.reply}):null,
   h(SendAnchor,{sentId:state.sentId}),h(Probe)))}
 window.fixture={act,setAppearance,viewport:()=>viewport,change:patch=>act(async()=>change(state=>({...state,...patch}))),
  mount:sentId=>{const r=createRoot(document.getElementById('root'));r.render(h(Chat,{sentId}));return r}};
`);

const HEADER = 96;

async function chat(t, { autoScroll = 'follow', sentId = null } = {}) {
  const dom = createDomFixture(code), w = dom.window, layout = layOut(w);
  w.fixture.setAppearance({ autoScroll });
  let mounted;
  await w.fixture.act(async () => { mounted = w.fixture.mount(sentId) });
  t.after(async () => { try { await w.fixture.act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
  w.document.querySelector('.chat-scroll').firstElementChild.style.paddingTop = `${HEADER}px`;
  await layout.frame();
  layout.wait(2000);
  return { w, layout, change: w.fixture.change, sent: () => layout.at(w.document.querySelector('[data-user-turn]')) };
}

test('a sent message glides to the top of the view, and the reply fills the room below it', async t => {
  const f = await chat(t);
  await f.change({ sentId: 'one' });
  await f.layout.frame();
  await f.layout.frame();
  assert.ok(f.sent() > HEADER && f.sent() < 600, `seen on its way: ${f.sent()}`);
  await f.layout.frames(700);
  assert.equal(f.sent(), HEADER);
  await f.change({ reply: 300 });
  await f.layout.frames(100);
  assert.equal(f.sent(), HEADER, 'the reply fits');
});

for (const [autoScroll, end] of [['follow', 0], ['stay', 300]]) {
  test(`a reply that outgrows the room is ${autoScroll === 'follow' ? 'followed' : 'left to the reader with Auto-scroll off'}`, async t => {
    const f = await chat(t, { autoScroll });
    await f.change({ sentId: 'one' });
    await f.layout.frames(700);
    await f.change({ reply: 600 - HEADER - 60 + 300 });
    await f.layout.frames(700);
    assert.equal(f.layout.left, end);
  });
}

test('a reader who touched the chat since the send is not followed', async t => {
  const f = await chat(t);
  await f.change({ sentId: 'one' });
  await f.layout.frames(700);
  const content = f.w.document.querySelector('.chat-scroll').firstElementChild;
  await f.w.fixture.act(async () => { touch(f.w, content, 'touchstart', 300); touch(f.w, content, 'touchend') });
  await f.change({ reply: 900 });
  await f.layout.frames(700);
  assert.equal(f.sent(), HEADER);
});

test('opening a chat whose newest message is still an echo is not a send', async t => {
  const f = await chat(t, { sentId: 'one' });
  await f.layout.frames(100);
  assert.equal(f.layout.left, 0);
  assert.equal(f.sent(), 540, 'at the end, as the newest message');
});
