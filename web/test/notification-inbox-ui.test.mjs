import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
const require = createRequire(resolve(root, 'web/package.json'));
const src = p => JSON.stringify(resolve(root, 'web/src', p));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {ChatInboxStrip} from ${src('app/inbox/ChatInboxStrip.tsx')};
import {NotificationInbox} from ${src('runtime/notification-inbox.ts')};
import {createOmpStore} from ${src('runtime/omp-store.ts')};
const wire=(n,extra={})=>({daemonId:'d1',notificationId:'d1-'+n,kind:'agent_end',title:'Fix retries',body:'reply '+n,sessionPath:'/a',tag:'t'+n,read:false,dismissed:false,...extra});
window.fixture={act,wire,mount({rows,role,path='/a',sessions=[]}){rows=rows.map(([n,extra])=>wire(n,extra));
  const acks=[];let phase={error:null};
  const inbox=new NotificationInbox({pollMs:0,api:{
    list:async()=>{if(phase.error)throw phase.error;return {daemonId:'d1',cursor:'c',notifications:rows}},
    ack:async b=>{if(phase.ackError)throw phase.ackError;acks.push(JSON.parse(JSON.stringify(b)));for(const row of rows)if(b.ids.includes(row.notificationId)){row.read=true;if(b.state==='dismissed')row.dismissed=true}},
    role:async()=>role}});
  const store=createOmpStore();store.getState().setSessions(sessions);
  const controller={notificationInbox:inbox,getStore:()=>store};
  const r=createRoot(document.getElementById('root'));
  const strip=(p,atLatest=true)=>r.render(h(ChatInboxStrip,{controller,sessionPath:p??path,atLatest}));
  return {inbox,acks,phase,strip,store,append:(n,extra)=>rows.push(wire(n,extra)),unmount:()=>r.unmount()};
}};
`);
const same = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
async function fixture(t, options) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  const f = w.fixture.mount(options);
  t.after(async () => { try { await act(async () => f.unmount()) } finally { dom.close() } });
  const q = s => [...w.document.querySelectorAll(s)];
  return {
    w, act, f, q, text: () => w.document.body.textContent,
    sync: () => act(async () => { await f.inbox.refresh(); await f.inbox.flush() }),
    click: s => act(async () => q(s)[0].click())
  };
}

const wait = ms => new Promise(r => setTimeout(r, ms));
test('the chat reads exactly the rows it rendered, after they were seen', async t => {
  const q = { kind: 'needs_input' };
  const f = await fixture(t, { role: 'control', rows: [[1, q], [2, q], [3, q], [4, q], [5, { ...q, sessionPath: '/b' }]] });
  await f.sync();
  await f.act(async () => f.f.strip());
  same(f.q('[data-testid="chat-inbox-row"]').map(r => r.getAttribute('data-id')), ['d1-4']);
  assert.equal(f.q('[data-testid="chat-inbox-more"]')[0].getAttribute('aria-expanded'), 'false');
  assert.equal(f.f.acks.length, 0, 'nothing is read the instant a row appears');
  await f.act(async () => { await wait(1500) }); await f.sync();
  same(f.f.acks, [{ daemonId: 'd1', ids: ['d1-4'], state: 'read' }]);
  await f.act(async () => f.q('[data-testid="chat-inbox-more"]')[0].click());
  const shown = f.q('[data-testid="chat-inbox-row"]').map(r => r.getAttribute('data-id'));
  // Three rows fit; the fourth unread question and the other conversation's are not on screen.
  same(shown, ['d1-4', 'd1-3', 'd1-2']);
  assert.equal(f.f.acks.length, 1, 'expanding alone is not an acknowledgement');
  await f.act(async () => { await wait(1500) }); await f.sync();
  same(f.f.acks, [{ daemonId: 'd1', ids: ['d1-4'], state: 'read' }, { daemonId: 'd1', ids: ['d1-3', 'd1-2'], state: 'read' }]);
  await f.act(async () => f.q('[data-testid="chat-inbox-more"]')[0].click());
  assert.equal(f.q('[data-testid="chat-inbox-row"]').length, 1);
  assert.equal(f.f.inbox.view().visible.find(n => n.notificationId === 'd1-1').read, false);
  assert.equal(f.f.inbox.view().visible.find(n => n.notificationId === 'd1-5').read, false);
});
test('a new failure is never buried under retained notifications', async t => {
  const q = { kind: 'needs_input' };
  const f = await fixture(t, { role: 'control', rows: [[1, q], [2, q], [3, q]] });
  await f.sync();
  await f.act(async () => f.f.strip());
  f.f.append(4, { kind: 'prompt_failed', body: 'Task failed' });
  await f.sync();
  same(f.q('[data-testid="chat-inbox-row"]').map(r => r.getAttribute('data-id')), ['d1-4']);
  assert.match(f.text(), /Task failed/);
});
test('a finished reply gets no row in its chat: the transcript is the reply, so seeing the chat reads it', async t => {
  const f = await fixture(t, { role: 'control', rows: [[1], [2], [3], [4], [5, { sessionPath: '/b' }], [6, { kind: 'needs_input' }]] });
  await f.sync();
  await f.act(async () => f.f.strip());
  same(f.q('[data-testid="chat-inbox-row"]').map(r => r.getAttribute('data-id')), ['d1-6']);
  assert.ok(!f.text().includes('Finished'));
  assert.equal(f.f.acks.length, 0, 'nothing is read the instant the chat opens');
  await f.act(async () => { await wait(1500) }); await f.sync();
  // Every finished reply of this chat, not only three; never the other conversation's.
  same(f.f.acks, [{ daemonId: 'd1', ids: ['d1-6', 'd1-4', 'd1-3', 'd1-2', 'd1-1'], state: 'read' }]);
  assert.equal(f.f.inbox.view().visible.find(n => n.notificationId === 'd1-5').read, false);
});
test('reading an older page leaves the reply unread until the reader reaches the live edge', async t => {
  const f = await fixture(t, { role: 'control', rows: [[1]] });
  await f.sync();
  await f.act(async () => f.f.strip(undefined, false));
  await f.act(async () => { await wait(1500) }); await f.sync();
  assert.equal(f.f.acks.length, 0);
  await f.act(async () => f.f.strip());
  await f.act(async () => { await wait(1500) }); await f.sync();
  same(f.f.acks, [{ daemonId: 'd1', ids: ['d1-1'], state: 'read' }]);
});
test('a hidden app reads nothing, and a read-only device never reads', async t => {
  const hidden = await fixture(t, { role: 'control', rows: [[1]] });
  Object.defineProperty(hidden.w.document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  await hidden.sync(); await hidden.act(async () => hidden.f.strip());
  await hidden.act(async () => { await wait(1500) }); await hidden.sync();
  assert.equal(hidden.f.acks.length, 0);
  const readonly = await fixture(t, { role: 'read', rows: [[1]] });
  await readonly.sync(); await readonly.act(async () => readonly.f.strip());
  await readonly.act(async () => { await wait(1500) }); await readonly.sync();
  assert.equal(readonly.f.acks.length, 0);
  assert.equal(readonly.q('[data-testid="chat-inbox-dismiss"]').length, 0);
});

test('a resolved question in Activity does not call for an answer', async t => {
  const f = await fixture(t, { role: 'control', rows: [[1, { kind: 'needs_input' }]], sessions: [{ path: '/a', status: 'idle' }] });
  await f.sync();
  await f.act(async () => f.f.strip());
  assert.match(f.text(), /Earlier question/);
  assert.doesNotMatch(f.text(), /Needs you/);
});
