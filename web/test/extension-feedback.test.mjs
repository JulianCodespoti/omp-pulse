import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h,act,useState} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {Composer} from ${JSON.stringify(resolve(root, 'web/src/app/composer/Composer.tsx'))};
import {ExtensionFeedback} from ${JSON.stringify(resolve(root, 'web/src/app/chat/ExtensionFeedback.tsx'))};
import {EMPTY_EXTENSION_FEEDBACK,reduceExtensionFeedback,recoverExtensionNotices,readExtensionDraft,consumeExtensionDraft} from ${JSON.stringify(resolve(root, 'web/src/runtime/extension-feedback.ts'))};
import {getDraftNamespace,readDraft,flushAllDraftWrites} from ${JSON.stringify(resolve(root, 'web/src/app/composer/use-draft.ts'))};
import {getAttachmentDraft} from ${JSON.stringify(resolve(root, 'web/src/runtime/attachment-draft.ts'))};
import {DaemonApi} from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
import {agentDiscussionReference} from ${JSON.stringify(resolve(root, 'web/src/domain/agent-discussion.ts'))};
import {OmpSessionController} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
import {ExtensionSurfaces} from ${JSON.stringify(resolve(root, 'web/src/runtime/extension-surfaces.ts'))};
import {OpenChat} from ${JSON.stringify(resolve(root, 'web/src/runtime/open-chat.ts'))};
import {createOmpStore} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
import {getOfflineQueueNamespace} from ${JSON.stringify(resolve(root, 'web/src/runtime/offline-queue.ts'))};
DaemonApi.prototype.getPromptConfig=async()=>({magicKeywords:[]});
window.photos=new Map();const sends=[];let update,currentView,catchUpController;const actions={current:null};
function App(){const [view,setView]=useState({path:'/a',allowed:true,feedback:{...EMPTY_EXTENSION_FEEDBACK,editorDraft:readExtensionDraft(getDraftNamespace(),'/a')}});update=setView;currentView=view;
const consume=id=>{if(catchUpController){catchUpController.consumeEditorDraft(view.path,id);return}consumeExtensionDraft(getDraftNamespace(),view.path,id);setView(v=>({...v,feedback:{...v.feedback,editorDraft:readExtensionDraft(getDraftNamespace(),v.path)}}))};
return h('div',null,h(ExtensionFeedback,{feedback:view.feedback}),h(Composer,{sessionPath:view.path,busy:!!view.busy,replyOffer:view.offer,sendAllowed:view.allowed,draftActionsRef:actions,extensionDraft:view.feedback.editorDraft,onConsumeExtensionDraft:consume,onSend:(...args)=>sends.push(args),onStop:()=>{}}));}
window.fixture={act,sends,actions,EMPTY_EXTENSION_FEEDBACK,reduceExtensionFeedback,recoverExtensionNotices,getDraftNamespace,readDraft,flushAllDraftWrites,
retainBeforeMount:event=>reduceExtensionFeedback(EMPTY_EXTENSION_FEEDBACK,event,getDraftNamespace(),'/a'),
receive:event=>update(v=>({...v,feedback:reduceExtensionFeedback(v.feedback,event,getDraftNamespace(),v.path)})),
startCatchUp:requests=>{
  const store=createOmpStore();
  const controller=catchUpController=new OmpSessionController(store,'','http://synthetic.invalid');
  store.getState().beginSession('/a');store.getState().setExtensionFeedback(()=>currentView.feedback);
  controller.chat.path='/a';
  store.subscribe(()=>update(v=>({...v,feedback:store.getState().extensionFeedback})));
  let finish;const held=new Promise(resolve=>{finish=resolve});
  controller.http.request=async()=>{await held;return {entries:[],endOffset:1,nextBefore:null,
    extensionFeedback:{type:'extension_ui_snapshot',requests},
    sessionState:{daemonInstanceId:'synthetic-daemon',revision:1,bindingEpoch:1,owner:{kind:'child',pid:1},
      turn:'idle',confidence:'confirmed',connection:'connected',observedAt:1,activity:null,capabilities:{read:true}}}};
  controller.frames.handleFrame({type:'resync'},0,'/a');
  return finish;
},
stopCatchUp:()=>catchUpController?.dispose(),
prepareFromTree:(path,text)=>{
  const store={getState:()=>({
    authRejected:false,setExtensionFeedback:apply=>update(v=>({...v,feedback:apply(v.feedback)})),
  })};
  const chat=new OpenChat();chat.path='/a';
  return new ExtensionSurfaces({store,chat,http:{},sends:{namespace:getOfflineQueueNamespace()}}).prepareEditorDraft(path,text);
},
switch:path=>{flushAllDraftWrites();update(v=>({...v,path,feedback:{...EMPTY_EXTENSION_FEEDBACK,editorDraft:readExtensionDraft(getDraftNamespace(),path)}}))},
prepareReference:()=>actions.current.prepareAgentResponse('/a',agentDiscussionReference({id:'worker',name:'Worker',source:'desktop',createdAt:7,connectionId:'desktop-a'})),
offer:(offer,busy=false)=>update(v=>({...v,offer,busy})),
allowed:allowed=>update(v=>({...v,allowed})),owner:()=>getAttachmentDraft(getDraftNamespace(),'/a'),
mount(){const r=createRoot(document.getElementById('root'));r.render(h(App));return r;}};
`, [{
  name: 'synthetic-attachment-storage',
  resolveId(id, importer) { return importer?.endsWith('/attachment-draft.ts') && id === './offline-queue' ? '\0attachments' : null; },
  load(id) {
    if (id !== '\0attachments') return null;
    return `export * from ${JSON.stringify(resolve(root, 'web/src/runtime/offline-queue.ts'))};
export const loadDraftAttachments=async(path,namespace)=>window.photos.get(namespace+':'+path)??[];
export const saveDraftAttachments=async(path,images,namespace)=>{window.photos.set(namespace+':'+path,images);return true};
export const registerDraftAttachmentFlusher=()=>()=>{};`;
  },
}]);
const editorFrame = (id, text) => ({ type: 'extension_ui_request', id, method: 'set_editor_text', text });
const snapshot = requests => ({ type: 'extension_ui_snapshot', requests });
async function fixture(t, text = '', photos = [], storage = [], initialEditor = null) {
  const dom = createDomFixture(code, { standstill: true }), w = dom.window, f = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.scrollIntoView = () => {};
  for (const [key, value] of storage) w.localStorage.setItem(key, value);
  const namespace = f.getDraftNamespace();
  if (text) w.localStorage.setItem(`omp-draft:${namespace}:/a`, text);
  w.photos.set(`${namespace}:/a`, photos);
  if (initialEditor) f.retainBeforeMount(initialEditor);
  let mounted;
  const act = async callback => {
    await f.act(async () => { await callback?.(); });
    await f.act(() => dom.clock.pass(20));
  };
  await act(() => { mounted = f.mount(); });
  t.after(async () => { try { await f.act(async () => { mounted.unmount(); f.stopCatchUp(); }); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const input = () => w.document.querySelector('[data-testid="composer-input"]');
  const click = label => act(() => {
    const button = [...w.document.querySelectorAll('button')].find(button => button.textContent === label);
    assert.ok(button, label); button.click();
  });
  const type = value => act(() => {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(input(), value);
    input().dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  return { w, f, act, input, click, type, receive: event => act(() => f.receive(event)),
    remount: () => act(() => { mounted.unmount(); mounted = f.mount(); }) };
}

test('extension text seeds an empty composer exactly, never sends, and consumed replay stays consumed after remount', async t => {
  const f = await fixture(t);
  const event = editorFrame('source-1:1', '  Prepared\ntext  ');
  await f.receive(event);
  assert.equal(f.input().value, event.text);
  assert.equal(f.f.sends.length, 0);
  await f.type('');
  await f.remount();
  await f.receive(snapshot([event]));
  assert.equal(f.input().value, '');
  assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"]'), null);
  await f.act(() => f.f.flushAllDraftWrites());
  const storage = Array.from({ length: f.w.localStorage.length }, (_, index) => {
    const key = f.w.localStorage.key(index);
    return [key, f.w.localStorage.getItem(key)];
  });
  const reloaded = await fixture(t, '', [], storage);
  await reloaded.receive(snapshot([event]));
  assert.equal(reloaded.input().value, '');
  assert.equal(reloaded.w.document.querySelector('[data-testid="extension-editor-draft"]'), null);
});

test('prepared text present at the initial editor mount becomes visible after draft hydration without replacing saved input', async t => {
  const event = editorFrame('initial-mount', '  Prepared before mount\nExact text  ');
  const empty = await fixture(t, '', [], [], event);
  assert.equal(empty.input().value, event.text);
  assert.equal(empty.f.readDraft('/a', empty.f.getDraftNamespace()), event.text);
  assert.equal(empty.w.document.querySelector('[data-testid="extension-editor-draft"]'), null);
  const occupied = await fixture(t, 'Already saved', [], [], event);
  assert.equal(occupied.input().value, 'Already saved');
  assert.match(occupied.w.document.querySelector('[data-testid="extension-editor-draft"]').textContent, /Prepared before mount/);
  assert.equal(occupied.f.readDraft('/a', occupied.f.getDraftNamespace()), 'Already saved');
  assert.equal(empty.f.sends.length + occupied.f.sends.length, 0);
});

test('existing typed text is protected; review can keep both, replace explicitly, or dismiss without replay resurrection', async t => {
  const f = await fixture(t, 'My unsent words');
  const event = editorFrame('source-1:2', 'Prepared words');
  await f.receive(event);
  assert.equal(f.input().value, 'My unsent words');
  await f.click('Add');
  assert.equal(f.input().value, 'My unsent words\n\nPrepared words');
  await f.receive(editorFrame('source-1:3', 'Replacement'));
  assert.equal(f.input().value, 'My unsent words\n\nPrepared words');
  await f.click('Replace');
  assert.equal(f.input().value, 'Replacement');
  const dismissed = editorFrame('source-1:4', 'Discard me');
  await f.receive(dismissed);
  await f.click('Dismiss');
  await f.remount();
  await f.receive(snapshot([dismissed]));
  assert.equal(f.input().value, 'Replacement');
  assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"]'), null);
  assert.equal(f.f.sends.length, 0);
});

test('prepared drafts follow their original conversation across switching and reload', async t => {
  const f = await fixture(t, 'Draft A');
  const event = editorFrame('source-1:5', 'For A');
  await f.receive(event);
  await f.act(() => f.f.switch('/b'));
  assert.equal(f.input().value, '');
  assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"]'), null);
  await f.type('Draft B');
  await f.act(() => f.f.switch('/a'));
  assert.equal(f.input().value, 'Draft A');
  await f.remount();
  assert.match(f.w.document.body.textContent, /For A/);
  await f.click('Add');
  assert.equal(f.input().value, 'Draft A\n\nFor A');
  await f.act(() => f.f.switch('/b'));
  assert.equal(f.input().value, 'Draft B');
  assert.equal(f.f.sends.length, 0);
});

test('photo-only input is not truly empty, and an empty editor update requires explicit clear', async t => {
  const photo = { data: 'cGhvdG8=', mimeType: 'image/png', previewUrl: 'data:image/png;base64,cGhvdG8=', name: 'kept.png', width: 1, height: 1 };
  const f = await fixture(t, '', [photo]);
  await f.receive(editorFrame('source-1:6', 'With photo'));
  assert.equal(f.input().value, '');
  assert.ok(f.w.document.querySelector('[data-testid="composer-attachments"]'));
  await f.click('Add');
  await f.receive(editorFrame('source-1:7', ''));
  assert.equal(f.input().value, 'With photo');
  await f.click('Clear');
  assert.equal(f.input().value, '');
  assert.ok(f.w.document.querySelector('[data-testid="composer-attachments"]'));
  assert.equal(f.f.sends.length, 0);
});

test('disabled sends and IME composition defer prepared text and do not dispatch Enter', async t => {
  const f = await fixture(t);
  await f.act(() => f.f.allowed(false));
  await f.receive(editorFrame('source-1:8', 'Wait for input'));
  assert.equal(f.input().value, '');
  await f.act(() => f.f.allowed(true));
  assert.equal(f.input().value, 'Wait for input');
  await f.type('');
  await f.act(() => f.input().dispatchEvent(new f.w.CompositionEvent('compositionstart', { bubbles: true })));
  await f.receive(editorFrame('source-1:9', 'After composition'));
  assert.equal(f.input().value, '');
  await f.act(() => f.input().dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  assert.equal(f.f.sends.length, 0);
  await f.act(() => f.input().dispatchEvent(new f.w.CompositionEvent('compositionend', { bubbles: true })));
  assert.equal(f.input().value, 'After composition');
});

test('notices retain severity, statuses update and clear, the reader preserves widget origin, snapshots remove stale feedback', async t => {
  const f = await fixture(t);
  const frame = (id, method, fields) => ({ type: 'extension_ui_request', id, method, ...fields });

  await f.receive(frame('n', 'notify', { message: 'Careful', notifyType: 'warning' }));
  assert.match(f.w.document.querySelector('[role="alert"]').textContent, /Careful/);
  await f.receive(frame('s', 'setStatus', { statusKey: 'review', statusText: 'Reviewing' }));
  await f.receive(frame('w', 'setWidget', { widgetKey: 'Summary', widgetLines: ['<b>plain</b>', 'second line'], widgetPlacement: 'belowEditor' }));
  assert.equal(f.w.document.querySelector('[data-testid="extension-widget"]'), null);
  await f.act(() => f.w.document.querySelector('[data-testid="extension-notice-toggle"]').click());
  assert.match(f.w.document.querySelector('[data-testid="extension-statuses"]').textContent, /Reviewing/);
  const below = f.w.document.querySelector('[data-testid="extension-widget"][data-placement="belowEditor"]');
  assert.equal(below.querySelector('pre').textContent, '<b>plain</b>\nsecond line');
  assert.equal(below.querySelector('b'), null);
  await f.receive(frame('s2', 'setStatus', { statusKey: 'review', statusText: 'Ready' }));
  assert.doesNotMatch(f.w.document.body.textContent, /Reviewing/);
  assert.match(f.w.document.querySelector('[data-testid="extension-statuses"]').textContent, /Ready/);
  await f.receive(frame('s3', 'setStatus', { statusKey: 'review' }));
  assert.doesNotMatch(f.w.document.body.textContent, /Ready/);
  await f.receive(frame('internal', 'setWidget', { widgetKey: 'omp-pulse:state', widgetLines: ['hidden bookkeeping'] }));
  assert.doesNotMatch(f.w.document.body.textContent, /hidden bookkeeping/);
  await f.receive(snapshot([]));
  assert.equal(f.w.document.querySelector('[data-testid="extension-notice"]'), null);
  assert.match(f.w.document.querySelector('[data-testid="extension-sheet"]').textContent, /Nothing yet/);
  assert.equal(f.f.sends.length, 0);
});
test('extension text does not replace a compact agent reference and adding retains its context', async t => {
  const f = await fixture(t, 'Discuss this');
  await f.act(() => { assert.equal(f.f.prepareReference(), null); });
  assert.ok(f.w.document.querySelector('[data-testid="compact-reference-details"]'));
  await f.receive(editorFrame('source-1:reference', 'Extra instructions'));
  assert.equal(f.input().value, 'Discuss this');
  assert.ok(f.w.document.querySelector('[data-testid="compact-reference-details"]'));
  await f.click('Add');
  assert.equal(f.input().value, 'Discuss this\n\nExtra instructions');
  assert.ok(f.w.document.querySelector('[data-testid="compact-reference-details"]'));
  assert.equal(f.f.sends.length, 0);
});

test('committed tree editor text uses the native prepared draft review without replacing typed input', async t => {
  const f = await fixture(t, 'Draft kept');
  const prepared = '  Earlier prompt\nExact text  ';
  await f.act(() => f.f.prepareFromTree('/a', prepared));
  assert.equal(f.input().value, 'Draft kept');
  assert.equal(f.f.readDraft('/a'), 'Draft kept');
  assert.match(f.w.document.querySelector('[data-testid="extension-editor-draft"]').textContent, /Earlier prompt/);
  await f.click('Add');
  assert.equal(f.input().value, 'Draft kept\n\n' + prepared);
  assert.equal(f.f.sends.length, 0);
});

test('a stale tree editor result cannot prepare text for another active conversation', async t => {
  const f = await fixture(t, 'Draft kept');
  await f.act(() => f.f.prepareFromTree('/b', 'Stale result'));
  assert.equal(f.input().value, 'Draft kept');
  assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"]'), null);
  assert.equal(f.f.sends.length, 0);
});

test('failed explicit preparation preserves the durable inbox and typed draft', async t => {
  const f = await fixture(t, 'My unsent text');
  await f.act(() => assert.equal(f.f.prepareFromTree('/a', 'Previously prepared'), true));
  const key = `omp-extension-drafts:${f.f.getDraftNamespace()}`;
  const saved = f.w.localStorage.getItem(key);
  const original = f.w.Storage.prototype.setItem;
  f.w.Storage.prototype.setItem = function(name, value) {
    if (name === key) throw new Error('Synthetic quota refusal');
    return original.call(this, name, value);
  };
  try {
    await f.act(() => assert.throws(() => f.f.prepareFromTree('/a', 'Not durable'), /quota refusal/));
    assert.equal(f.w.localStorage.getItem(key), saved);
    assert.equal(f.input().value, 'My unsent text');
    assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"] pre').textContent, 'Previously prepared');
  } finally {
    f.w.Storage.prototype.setItem = original;
  }
  await f.remount();
  assert.equal(f.input().value, 'My unsent text');
  assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"] pre').textContent, 'Previously prepared');
  assert.equal(f.f.sends.length, 0);
});

for (const typed of [false, true]) test(`resync restores extension feedback and prepared text through the real composer (typed during read=${typed})`, async t => {
  const f = await fixture(t);
  await f.receive({ type: 'extension_ui_request', id: 'old-status', method: 'setStatus', statusKey: 'review', statusText: 'Reviewing before missed updates' });
  let finish;
  const prepared = '  Recovered prepared text\nExact spacing  ';
  await f.act(() => { finish = f.f.startCatchUp([editorFrame('recovered-editor', prepared)]); });
  if (typed) await f.type('My newer unsent words');
  await f.act(() => finish());
  assert.doesNotMatch(f.w.document.body.textContent, /Reviewing before missed updates/);
  assert.equal(f.input().value, typed ? 'My newer unsent words' : prepared);
  if (typed) {
    assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"] pre').textContent, prepared);
    await f.click('Add');
    assert.equal(f.input().value, 'My newer unsent words\n\n' + prepared);
  } else {
    assert.equal(f.w.document.querySelector('[data-testid="extension-editor-draft"]'), null);
  }
  assert.equal(f.f.sends.length, 0);
});

const offer = { sessionPath:'/a', id:'next', choices:['Run the checks', 'Show me the diff'] };
const ghost = f => f.w.document.querySelector('[data-testid="composer-reply-ghost"]');
const key = (f, value, init = {}) => {
  const e = new f.w.KeyboardEvent('keydown', {key:value, bubbles:true, cancelable:true, ...init});
  f.input().dispatchEvent(e);
  return e.defaultPrevented;
};
const edit = (f, data, inputType = 'insertText', isComposing = false) => {
  Object.getOwnPropertyDescriptor(f.w.HTMLTextAreaElement.prototype, 'value').set.call(f.input(), data);
  f.input().dispatchEvent(new f.w.InputEvent('input', {bubbles:true, inputType, data, isComposing}));
};
const swipe = (f, from, to) => {
  for (const [type, x] of [['touchstart', from], ['touchend', to]]) {
    const event = new f.w.Event(type, {bubbles:true});
    const point = {clientX:x, clientY:30};
    Object.assign(event, {touches: type==='touchstart' ? [point] : [], changedTouches:[point]});
    f.input().dispatchEvent(event);
  }
};

test('a prediction occupies the input, not a chip row, and focusing it does not type or enable send', async t=>{
  const f=await fixture(t); await f.act(()=>f.f.offer(offer));
  assert.equal(ghost(f)?.textContent,offer.choices[0]);
  assert.equal(ghost(f).parentElement,f.input().parentElement);
  assert.equal(f.w.document.querySelector('[data-testid="composer-suggested-reply"]'),null);
  assert.equal(f.input().placeholder,'');
  assert.notEqual(f.w.document.activeElement,f.input());
  await f.act(()=>f.input().focus());
  assert.equal(f.input().value,'');assert.equal(f.f.readDraft('/a'),'');
  assert.equal(f.w.document.querySelector('[data-testid="composer-reply-hint"]').textContent,'Space to accept');
  assert.equal(!!f.input().form.querySelector('button[type="submit"]:enabled'),false);
  await f.act(()=>key(f,'Enter'));assert.equal(f.f.sends.length,0);assert.equal(f.input().value,'');
  await f.type('My own words');assert.equal(ghost(f),null);assert.equal(f.input().value,'My own words');
});

for (const accept of [' ', 'Android Space', 'Tab', 'ArrowRight', 'hint', 'alternative']) test(`inline reply via ${accept} is an editable saved draft, never a send`, async t => {
  const f=await fixture(t);await f.act(()=>f.f.offer(offer));await f.act(()=>f.input().focus());
  if(accept==='alternative')await f.act(()=>swipe(f,180,50));
  const expected=offer.choices[accept==='alternative'?1:0];
  assert.ok(ghost(f)?.textContent.startsWith(expected));
  await f.act(()=>{
    if(accept==='hint')f.w.document.querySelector('[data-testid="composer-reply-hint"]').click();
    else if(accept==='Android Space')edit(f,' ');
    else assert.equal(key(f,accept==='alternative'?' ':accept),true);
  });
  assert.equal(f.input().value,expected);
  assert.equal(f.w.document.activeElement,f.input());
  assert.equal(f.input().selectionStart,expected.length);
  assert.equal(f.f.readDraft('/a'),expected);
  assert.equal(ghost(f),null);
  await f.type(`${expected} first`);
  assert.equal(f.input().value,`${expected} first`);assert.equal(f.f.sends.length,0);
});

test('a suggestion never replaces another draft, an IME edit, a different session or an attachment',async t=>{
  const f=await fixture(t,'Writing');await f.act(()=>f.f.offer(offer));assert.equal(ghost(f),null);
  await f.type('');await f.act(()=>f.f.flushAllDraftWrites());
  await f.act(()=>f.f.offer(offer,true));assert.equal(ghost(f),null);
  await f.act(()=>f.f.offer(offer));await f.act(()=>f.input().focus());assert.ok(ghost(f));
  await f.act(()=>{f.input().value='uncommitted';f.w.document.querySelector('[data-testid="composer-reply-hint"]').click()});
  assert.equal(f.input().value,'uncommitted');
  await f.act(()=>{f.input().value='';f.input().dispatchEvent(new f.w.CompositionEvent('compositionstart',{bubbles:true}))});
  assert.equal(ghost(f),null);
  await f.act(()=>f.input().dispatchEvent(new f.w.CompositionEvent('compositionend',{bubbles:true})));
  await f.act(()=>f.f.switch('/b'));assert.equal(ghost(f),null);
  const other=await fixture(t,'',[{data:'AA==',mimeType:'image/png',previewUrl:'data:image/png;base64,AA==',name:'test.png',width:1,height:1}]);
  await other.act(()=>other.f.offer(offer));assert.equal(ghost(other),null);
});
for(const input of ['insertFromPaste','insertFromDrop','insertReplacementText','insertCompositionText','composing'])test(`a space from ${input} is not an acceptance`,async t=>{
  const f=await fixture(t);await f.act(()=>f.f.offer(offer));await f.act(()=>f.input().focus());
  await f.act(()=>edit(f,' ',input==='composing'?'insertText':input,input==='composing'));
  assert.equal(f.input().value,' ');assert.equal(f.f.sends.length,0);
});

test('dismiss or type instead of accepting, and keep the next turn’s suggestion',async t=>{
  const f=await fixture(t);await f.act(()=>f.f.offer(offer));await f.act(()=>f.input().focus());
  await f.act(()=>key(f,'Escape'));await f.act(()=>f.f.offer({...offer}));assert.equal(ghost(f),null);
  await f.act(()=>f.f.offer({...offer,id:'next2'}));assert.ok(ghost(f));
  assert.equal(f.w.document.querySelector('[data-testid="composer-reply-hint"]'),null,'the hint was already taught today');
  await f.act(()=>key(f,'Backspace'));assert.equal(ghost(f),null);
  assert.equal(f.input().value,'');assert.equal(f.f.sends.length,0);
});

const suggestionButton = f => f.w.document.querySelector('[data-testid="composer-replies"]');
const replies = f => [...f.w.document.querySelectorAll('[data-testid="composer-reply-choice"]')];

test('the original and alternatives stay within reach after typing, leaving, inserting and deleting', async t => {
  const f = await fixture(t);
  assert.equal(suggestionButton(f), null);
  await f.act(() => f.f.offer(offer));
  assert.ok(suggestionButton(f));
  await f.type('Check the docs too.');
  await f.act(() => f.f.switch('/b'));
  assert.equal(suggestionButton(f), null);
  await f.act(() => f.f.switch('/a'));
  await f.act(() => suggestionButton(f).click());
  assert.deepEqual(replies(f).map(node => node.textContent), offer.choices);
  assert.equal(f.input().value, 'Check the docs too.');
  await f.act(() => replies(f)[1].click());
  const combined = 'Check the docs too.\n\nShow me the diff';
  assert.equal(f.input().value, combined);
  assert.equal(f.f.readDraft('/a'), combined);
  assert.equal(f.input().selectionStart, combined.length);
  assert.ok(suggestionButton(f));
  await f.type('');
  assert.equal(ghost(f)?.querySelector('span')?.textContent, offer.choices[0]);
  await f.act(() => key(f, 'Escape'));
  assert.equal(ghost(f), null);
  await f.act(() => suggestionButton(f).click());
  await f.act(() => replies(f)[0].click());
  assert.equal(f.input().value, offer.choices[0]);
  await f.type('');
  assert.ok(suggestionButton(f));
  assert.equal(f.f.sends.length, 0);
});

test('a hidden inline hint still has a touch action; it cannot overwrite a newer editor or join a command', async t => {
  const f = await fixture(t);
  await f.act(() => f.f.offer(offer));
  await f.act(() => f.input().focus());
  await f.act(() => key(f, 'Backspace'));
  assert.equal(ghost(f), null);
  await f.act(() => suggestionButton(f).click());
  await f.act(() => {
    f.w.localStorage.setItem(`omp-draft:${f.f.getDraftNamespace()}:/a`, 'Another view');
    replies(f)[0].click();
  });
  assert.equal(f.input().value, 'Another view');
  for (const draft of ['!echo ok', '  /new', '?explain', offer.choices[0]]) {
    await f.type(draft);
    await f.act(() => suggestionButton(f).click());
    assert.equal(replies(f)[0].getAttribute('aria-disabled'), 'true');
    await f.act(() => replies(f)[0].click());
    assert.equal(f.input().value, draft);
    await f.act(() => f.f.offer(null));
    await f.act(() => f.f.offer(offer));
  }
  assert.equal(f.f.sends.length, 0);
});

test('routine reports cannot evict a failure or reset expiry during concurrent replay', async t => {
  const { f } = await fixture(t);
  const notice = (id, notifyType) => ({ type: 'extension_ui_request', method: 'notify', id, message: id, notifyType });
  const warning = notice('warning', 'warning');
  const before = f.reduceExtensionFeedback(f.EMPTY_EXTENSION_FEEDBACK, warning, '', '/a', 100);
  let state = f.reduceExtensionFeedback(before, notice('failure', 'error'), '', '/a', 200);
  state = f.recoverExtensionNotices(state, { type: 'extension_ui_snapshot', requests: [warning] }, before, '', '/a');
  assert.equal(state.notices.find(n => n.id === 'warning').receivedAt, 100);
  for (let i = 0; i < 40; ++i) state = f.reduceExtensionFeedback(state, notice('n'+i, 'info'), '', '/a', 300+i);
  assert.equal(state.notices.length, 24);
  assert.ok(state.notices.some(n => n.id === 'failure'));
  assert.ok(state.notices.some(n => n.id === 'warning'));
});


test('device snapshot is scoped to one chat and one accepted user turn, never a command', async t => {
  const f = await fixture(t, 'Original');
  const q = id => f.w.document.querySelector(`[data-testid="${id}"]`);
  const tap = id => f.act(() => q(id).click());
  const send = () => f.act(() => f.input().form.requestSubmit());
  const attach = async () => {
    await tap('composer-plus-btn'); await tap('composer-device-context');
    const block = q('device-context-preview').textContent;
    await tap('device-context-attach');
    return block;
  };
  await attach();
  await f.act(() => f.f.switch('/b'));
  assert.equal(q('device-context-chip'), null);
  await f.act(() => f.f.switch('/a'));
  assert.equal(q('device-context-chip'), null);
  const block = await attach();
  assert.equal(f.input().value, 'Original');
  for (const command of ['/compact', '!echo hello', '?aside']) {
    await f.type(command); await send();
    assert.equal(f.f.sends.length, 0);
  }
  await f.type('First'); await send();
  assert.equal(f.f.sends[0][0], `First\n\n${block}`);
  assert.equal(q('device-context-chip'), null);
  await f.type('Second'); await send();
  assert.equal(f.f.sends[1][0], 'Second');
  assert.equal(f.f.sends[0][0], `First\n\n${block}`);
  assert.ok(!JSON.stringify(f.w.localStorage).includes('device_context'));
});
