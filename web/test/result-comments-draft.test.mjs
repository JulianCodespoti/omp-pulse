import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// The real Composer, its draft text and its photo tray, with comments arriving
// the way a viewer sends them. Only decoding, drawing and IndexedDB are stood
// in for: a "picture" here is the list of numbers marked on it.
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h,act,useState} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {Composer} from ${JSON.stringify(resolve(root, 'web/src/app/composer/Composer.tsx'))};
import {Notices} from ${JSON.stringify(resolve(root, 'web/src/app/Notices.tsx'))};
import {useCommentHost} from ${JSON.stringify(resolve(root, 'web/src/app/comments/comment-host.ts'))};
import {flushAllDraftWrites,getDraftNamespace,readDraft} from ${JSON.stringify(resolve(root, 'web/src/app/composer/use-draft.ts'))};
import {getAttachmentDraft} from ${JSON.stringify(resolve(root, 'web/src/runtime/attachment-draft.ts'))};
import {DaemonApi} from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
DaemonApi.prototype.getPromptConfig=async()=>({magicKeywords:[]});
window.drafts=new Map();
const sends=[];let setView;
function Viewer(){window.host=useCommentHost('/chat/a.jsonl');return null}
function App(){const [view,update]=useState({path:'/chat/a.jsonl',allowed:true,readOnly:false});setView=update;
 return h('div',null,h(Viewer),h(Notices),h(Composer,{key:view.path,sessionPath:view.path,busy:false,sendAllowed:view.allowed,readOnlyDevice:view.readOnly,commands:[],onStop(){},
  onSend:async(text,images,path,onSaved)=>{sends.push({text,images});await window.sending;await onSaved()}}))}
window.fixture={act,sends,setView:patch=>setView(v=>({...v,...patch})),flushAllDraftWrites,
 draft:()=>readDraft('/chat/a.jsonl',getDraftNamespace()),owner:()=>getAttachmentDraft(getDraftNamespace(),'/chat/a.jsonl'),
 mount(){const r=createRoot(document.getElementById('root'));r.render(h(App));return r}};
`, [{
  name: 'stand-ins',
  resolveId(id, importer) {
    if (importer?.endsWith('/attachment-draft.ts') && id === './offline-queue') return '\0storage';
    if (/\/(?:Composer\.tsx|use-result-comments\.ts)$/.test(importer ?? '') && id === './image-intake') return '\0intake';
    return null;
  },
  load(id) {
    if (id === '\0storage') return `export * from ${JSON.stringify(resolve(root, 'web/src/runtime/offline-queue.ts'))};
export const loadDraftAttachments=async(path,namespace)=>window.drafts.get(namespace+':'+path)??[];
export const saveDraftAttachments=async(path,images,namespace)=>{window.drafts.set(namespace+':'+path,images);return true};
export const registerDraftAttachmentFlusher=()=>()=>{};`;
    if (id === '\0intake') return `export const MAX_IMAGES=2;export const PAYLOAD_TOO_LARGE_COPY='too large';export const imagesTooLargeToSend=()=>false;
const draw=async(file,paint)=>{await window.held;const marks=[];const context=new Proxy({fillText:text=>marks.push(text)},{get:(target,key)=>target[key]??(()=>{}),set:()=>true});paint?.(context,100,100);
 return{data:file.name+' ['+marks.join()+']',mimeType:file.type,previewUrl:'data:image/png;base64,c3ludGhldGlj',name:file.name}};
export const processImageFile=draw;
export const intakeFiles=async(files,count,paint)=>count>=MAX_IMAGES?{images:[],error:'You can add up to 2 images per message.'}:{images:await Promise.all([...files].map(file=>draw(file,paint)))};`;
    return null;
  },
}]);

async function fixture(t, draft = '') {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  const act = async (fn) => {
    let result;
    await f.act(async () => { result = await fn?.(); });
    await f.act(async () => { await new Promise((done) => w.setTimeout(done, 20)); });
    return result;
  };
  let mounted;
  await act(() => { mounted = f.mount(); });
  t.after(async () => { try { await f.act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const get = (selector) => w.document.querySelector(selector);
  const all = (selector) => [...w.document.querySelectorAll(selector)];
  const input = () => get('[data-testid="composer-input"]');
  const type = (value) => act(() => {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(input(), value);
    input().dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  if (draft) await type(draft);
  const file = (path, page) => ({ session: '/chat/a.jsonl', key: page ? `${path}#${page}` : path, path, name: path.split('/').at(-1), page });
  const spot = (path, x, note, page) => act(() => w.host.save({ subject: file(path, page), note, place: { kind: 'spot', spot: { x, y: 0.5, width: 0, height: 0 } } }, new w.Blob(['picture'], { type: 'image/png' })));
  const cell = (name, note) => act(() => w.host.save({ subject: file('out/figures.xlsx'), note, place: { kind: 'cell', sheet: 'Q2', cell: name, value: '12' } }));
  return {
    w, f, act, get, all, input, type, spot, cell,
    click: (target) => act(() => (typeof target === 'string' ? get(target) : target).click()),
    pictures: () => Array.from(f.owner().getSnapshot().images, (image) => image.data),
    rows: () => all('[data-testid="comment-row"]').map((row) => row.querySelector('[data-testid="comment-open"]').getAttribute('aria-label')),
    saved: async () => { await act(() => f.flushAllDraftWrites()); return f.draft(); },
  };
}

test('comments join the draft beside the person’s own words; two on one picture share it', async (t) => {
  const f = await fixture(t, 'Please fix these.');
  assert.equal(await f.spot('out/shot.png', 0.1, 'Too dark'), null);
  assert.equal(await f.spot('out/shot.png', 0.9, 'Label cut off'), null);
  assert.equal(await f.cell('B7', 'Wrong total'), null);
  assert.equal(f.input().value, 'Please fix these.');
  assert.deepEqual(f.rows(), ['Comment 1 on shot.png: Too dark', 'Comment 2 on shot.png: Label cut off', 'Comment 3 on figures.xlsx, Q2 B7: Wrong total']);
  assert.deepEqual(f.pictures(), ['shot.png [1,2]']);
  assert.equal(f.all('[data-testid="attachment-remove"]').length, 0, 'a marked picture is not also a loose photo');
  await f.click('[data-testid="composer-send-btn"]');
  assert.equal(f.f.sends.length, 1);
  assert.match(f.f.sends[0].text, /^Please fix these\.\n\nComment 1 on `out\/shot\.png`, .*\nToo dark\n\nComment 2 on .*\nLabel cut off\n\nComment 3 on `out\/figures\.xlsx`, sheet “Q2”, cell B7, .*\nWrong total$/);
  assert.deepEqual(Array.from(f.f.sends[0].images, (image) => image.data), ['shot.png [1,2]']);
  assert.deepEqual([f.rows(), f.pictures(), await f.saved()], [[], [], ''], 'and the next message starts empty');
});

test('a removed comment takes its mark along, and a send waits until it has', async (t) => {
  const f = await fixture(t, 'Look');
  await f.spot('out/shot.png', 0.1, 'Too dark');
  await f.spot('out/shot.png', 0.9, 'Label cut off');
  let release;
  f.w.held = new Promise((done) => { release = done; });
  await f.click(f.all('[data-testid="comment-row-remove"]')[0]);
  assert.deepEqual(f.rows(), ['Comment 2 on shot.png: Label cut off']);
  assert.equal(f.get('[data-testid="composer-send-btn"]').disabled, true, 'the picture still shows the mark of the comment that is gone');
  await f.act(() => release());
  assert.deepEqual(f.pictures(), ['shot.png [2]']);
  await f.click('[data-testid="comment-row-remove"]');
  assert.deepEqual([f.rows(), f.pictures(), f.input().value, await f.saved()], [[], [], 'Look', 'Look']);
  assert.equal(f.f.sends.length, 0);
});

test('Undo brings a comment and its mark back, under a new number when its own has gone to another', async (t) => {
  const f = await fixture(t);
  const undo = () => f.click(f.all('button').findLast((button) => button.textContent === 'Undo'));
  await f.spot('out/report.pdf', 0.5, 'Wrong year', 3);
  const written = await f.saved();
  await f.click('[data-testid="comment-row-remove"]');
  assert.deepEqual([f.rows(), f.pictures()], [[], []]);
  await undo();
  assert.equal(await f.saved(), written);
  assert.deepEqual(f.pictures(), ['report.pdf, page 3 [1]']);
  await f.click('[data-testid="comment-row-remove"]');
  await f.cell('B7', 'Wrong total');
  await undo();
  assert.deepEqual(f.rows(), ['Comment 1 on figures.xlsx, Q2 B7: Wrong total', 'Comment 2 on report.pdf, page 3: Wrong year']);
  assert.deepEqual(f.pictures(), ['report.pdf, page 3 [2]']);
});

test('a comment can be changed from its row, words only', async (t) => {
  const f = await fixture(t);
  await f.spot('out/shot.png', 0.1, 'Too dark');
  f.w.held = new Promise(() => {});
  await f.click('[data-testid="comment-open"]');
  const note = f.get('[data-testid="comment-note"]');
  assert.equal(note.value, 'Too dark');
  await f.act(() => {
    Object.getOwnPropertyDescriptor(f.w.HTMLTextAreaElement.prototype, 'value').set.call(note, 'Much too dark');
    note.dispatchEvent(new f.w.Event('input', { bubbles: true }));
  });
  await f.click('[data-testid="comment-save"]');
  assert.deepEqual(f.rows(), ['Comment 1 on shot.png: Much too dark']);
  assert.match(await f.saved(), /marked 1 in the attached picture:\nMuch too dark$/);
  assert.deepEqual(f.pictures(), ['shot.png [1]']);
});

test('a comment with no room for its picture is refused and leaves nothing behind', async (t) => {
  const f = await fixture(t, 'Look');
  await f.spot('out/a.png', 0.1, 'One');
  await f.spot('out/b.png', 0.1, 'Two');
  const before = await f.saved();
  assert.match(await f.spot('out/c.png', 0.1, 'Three'), /up to 2 images/);
  assert.equal(await f.spot('out/b.png', 0.9, 'Same picture, so there is room'), null);
  assert.deepEqual(f.pictures(), ['a.png [1]', 'b.png [2,3]']);
  assert.ok((await f.saved()).startsWith(before));
});

test('a draft that is a command is not commented into', async (t) => {
  const f = await fixture(t, '!make test');
  assert.match(await f.spot('out/shot.png', 0.1, 'Too dark'), /starts with a command/);
  assert.deepEqual([f.pictures(), await f.saved()], [[], '!make test']);
});

test('comments are still comments after a look at another chat', async (t) => {
  const f = await fixture(t, 'Look');
  await f.spot('out/shot.png', 0.1, 'Too dark');
  await f.spot('out/shot.png', 0.9, 'Label cut off');
  await f.act(() => f.f.setView({ path: '/chat/b.jsonl' }));
  assert.equal(f.w.host, null, 'the file is not from the chat that is open now');
  assert.deepEqual(f.rows(), []);
  await f.act(() => f.f.setView({ path: '/chat/a.jsonl' }));
  assert.equal(f.input().value, 'Look');
  assert.equal(f.rows().length, 2);
  await f.act(() => f.w.host.remove(1));
  assert.deepEqual(f.pictures(), ['shot.png [2]']);
});

/** A photo of the person's own, which no comment is on. */
const photo = { data: 'own photo', mimeType: 'image/png', previewUrl: 'data:image/png;base64,c3ludGhldGlj', name: 'own.png', recoveryId: 'own' };
const WORDS = 'Half a thought\n\nwith a second paragraph';

test('comments sent from a viewer leave what else is in the draft, and it is saved all the while', async (t) => {
  const f = await fixture(t, WORDS);
  await f.saved();
  await f.act(() => f.f.owner().restoreImage(0, photo));
  await f.spot('out/shot.png', 0.1, 'Too dark\n\nAnd too small');
  await f.cell('B7', 'Wrong total');
  const saved = [];
  const { setItem, removeItem } = f.w.Storage.prototype;
  f.w.Storage.prototype.setItem = function(key, value) { if (key.startsWith('omp-draft:')) saved.push(value); setItem.call(this, key, value); };
  f.w.Storage.prototype.removeItem = function(key) { if (key.startsWith('omp-draft:')) saved.push(''); removeItem.call(this, key); };
  assert.equal(await f.act(() => f.w.host.send()), null);
  assert.equal(f.f.sends.length, 1);
  assert.match(f.f.sends[0].text, /^Comment 1 on `out\/shot\.png`, .*\nToo dark\n\nAnd too small\n\nComment 2 on .*\nWrong total$/);
  assert.deepEqual(Array.from(f.f.sends[0].images, (image) => image.data), ['shot.png [1]']);
  assert.deepEqual([f.input().value, f.rows(), f.pictures(), await f.saved()], [WORDS, [], ['own photo'], WORDS]);
  assert.ok(saved.length);
  for (const value of saved) assert.match(value, /Half a thought/, 'a crash at any moment finds the words');
  // The next message is the person's own, and all of it.
  await f.click('[data-testid="composer-send-btn"]');
  assert.deepEqual([f.f.sends[1].text, f.f.sends[1].images.length], [WORDS, 1]);
});

test('comments that were sent leave the draft of a chat that is no longer open', async (t) => {
  const f = await fixture(t, WORDS);
  await f.act(() => f.f.owner().restoreImage(0, photo));
  await f.spot('out/shot.png', 0.1, 'Too dark');
  let release;
  f.w.sending = new Promise((done) => { release = done; });
  let sent;
  await f.act(() => { sent = f.w.host.send(); });
  await f.act(() => f.f.setView({ path: '/chat/b.jsonl' }));
  await f.act(() => release());
  assert.equal(await sent, null);
  const tray = [...f.w.drafts.values()].flatMap((images) => Array.from(images, (image) => image.data));
  assert.deepEqual([f.f.draft(), tray], [WORDS, ['own photo']]);
  await f.act(() => f.f.setView({ path: '/chat/a.jsonl' }));
  assert.deepEqual([f.input().value, f.rows()], [WORDS, []]);
});

test('comments that could not be sent stay, and so does the rest', async (t) => {
  const f = await fixture(t, WORDS);
  await f.spot('out/shot.png', 0.1, 'Too dark');
  const before = await f.saved();
  f.w.sending = Promise.reject(new Error('No room on this phone'));
  assert.match(await f.act(() => f.w.host.send()), /No room/);
  assert.deepEqual([await f.saved(), f.rows().length, f.pictures()], [before, 1, ['shot.png [1]']]);
});

test('nothing can be commented on where nothing can be sent', async (t) => {
  const f = await fixture(t);
  assert.ok(f.w.host);
  await f.act(() => f.f.setView({ allowed: false }));
  assert.equal(f.w.host, null);
  await f.act(() => f.f.setView({ allowed: true, readOnly: true }));
  assert.equal(f.w.host, null);
});
