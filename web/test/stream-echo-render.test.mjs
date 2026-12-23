import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
import {pastPreviewDelay} from './support/preview-delay.mjs';
const require=createRequire(resolve(root,'web/package.json'));
const code=await bundleDomFixture(`
import {createElement as h,act,useSyncExternalStore} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {MessageParts} from ${JSON.stringify(resolve(root,'web/src/app/parts/MessageParts.tsx'))};
import {tellChat} from ${JSON.stringify(resolve(root,'web/test/support/transcript.mjs'))};
import {createOmpStore} from ${JSON.stringify(resolve(root,'web/src/runtime/omp-store.ts'))};
import {LiveReply} from ${JSON.stringify(resolve(root,'web/src/runtime/live-reply.ts'))};
import {OpenChat} from ${JSON.stringify(resolve(root,'web/src/runtime/open-chat.ts'))};
import {PromptTiming} from ${JSON.stringify(resolve(root,'web/src/runtime/prompt-timing.ts'))};
import {entryToUiMessage} from ${JSON.stringify(resolve(root,'web/src/domain/messages.ts'))};
const store=createOmpStore();const chat=new OpenChat();chat.path='/synthetic';
const live=new LiveReply({store,chat,state:{clockShift:0},timing:new PromptTiming(),onLost(){}});
function Transcript(){const messages=useSyncExternalStore(store.subscribe,()=>store.getState().messages);return h('section',{'data-history':true},messages.map(m=>h(MessageParts,{key:m.id,message:m})));}
function Live(){const shown=useSyncExternalStore(store.subscribe,()=>store.getState().streamingMessage);return shown?h('section',{'data-live':true},h(MessageParts,{message:shown,isStreaming:true})):null;}
window.fixture={act,store,live,...tellChat(store),persist:message=>window.fixture.save([entryToUiMessage({type:'message',id:'persisted',message},0)]),mount(){const r=createRoot(document.getElementById('root'));r.render(h('main',{},h(Transcript),h(Live)));return r;}};
`,[{name:'test-import-meta',options(options){return {...options,transform:{...options.transform,define:{...options.transform?.define,'import.meta':'{}'}}}}}]);
const text='This answer should appear once.';
const reply=(id,key='response:r1')=>({id,responseKey:key,role:'assistant',text,parts:[{kind:'text',text}]});
async function fixture(t){const dom=createDomFixture(code),w=dom.window,{act,store}=w.fixture;let r;await act(async()=>{r=w.fixture.mount()});t.after(async()=>{try{await act(async()=>r.unmount());assert.deepEqual(dom.blocked,[])}finally{dom.close()}});return{w,act,store,count:()=>w.document.body.textContent.split(text).length-1,told:fn=>act(async()=>fn(w.fixture))};}
test('distinct responses containing identical words remain two genuine messages',async t=>{
 const f=await fixture(t);await f.told(({read,write})=>{read([reply('persisted')]);write(reply('live:r2','response:r2'))});assert.equal(f.count(),2);
});

test('real live reply replay keeps prose single through history, tool start/update/end and commit',async t=>{
 const f=await fixture(t),wire={role:'assistant',responseId:'r1',timestamp:1700000000000,content:[{type:'text',text},{type:'toolCall',id:'t1',name:'bash',arguments:{command:'fixture command'}}]};
 await f.act(async()=>f.w.fixture.live.setStreamingMessage(wire));assert.equal(f.count(),1);
 await f.act(async()=>f.w.fixture.persist(wire));assert.equal(f.count(),1);
 for(const event of [
  {type:'tool_execution_start',toolCallId:'t1',toolName:'bash',args:{command:'fixture command'}},
  {type:'tool_execution_update',toolCallId:'t1',partialResult:'fixture output'},
  {type:'tool_execution_end',toolCallId:'t1',result:'fixture output',isError:false},
 ]){await f.act(async()=>f.w.fixture.live.reduceToolExecution(event));assert.equal(f.count(),1,event.type);}
 await f.act(async()=>f.w.fixture.live.commitStreamingMessage(wire));assert.equal(f.count(),1);assert.equal(f.store.getState().messages.length,1);assert.equal(f.store.getState().streamingMessage === null, true);
 const tool=f.store.getState().messages[0].parts.find(p=>p.kind==='tool');assert.equal(tool.state,'ok');assert.equal(tool.output,'fixture output');
});
