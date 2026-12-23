import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
import {layOut} from './support/transcript-layout.mjs';

// Real React, real TranscriptViewport, real Conversation over a model of layout.
const require=createRequire(resolve(root,'web/package.json'));
const reactPath=JSON.stringify(require.resolve('react'));
const domPath=JSON.stringify(require.resolve('react-dom/client'));

const conversationCode=await bundleDomFixture(`
 import {createElement as h,act,useState} from ${reactPath};
 import {createRoot} from ${domPath};
 import {useTranscriptViewport} from ${JSON.stringify(resolve(root,'web/src/components/ai-elements/transcript-viewport.tsx'))};
 import {Conversation,ConversationContent} from ${JSON.stringify(resolve(root,'web/src/components/ai-elements/conversation.tsx'))};
 let viewport;
 function Probe(){viewport=useTranscriptViewport();return null}
 function Row(){
  const [open,setOpen]=useState(false);
  return h('div',null,
   h('button',{type:'button','data-testid':'row','data-h':40,['aria-expanded']:open,onClick:()=>{setOpen(v=>!v);window.onToggle?.()}},'row'),
   open?h('div',{'data-testid':'panel','data-h':200},'detail'):null);
 }
 window.fixture={act,viewport:()=>viewport,mount:({above,below})=>{
  const r=createRoot(document.getElementById('root'));
  r.render(h(Conversation,null,h(ConversationContent,{scrollClassName:'chat-scroll'},h('div',{'data-testid':'above','data-h':above}),h(Row),h('div',{'data-h':below}),h(Probe))));
  return r;
 }};
`);

// The row starts 100 px down a 600 px screen, with a late picture or a streaming block somewhere above it.
async function conversation(t,{above=300,below=1660,scrolled=200}={}){
  const dom=createDomFixture(conversationCode),w=dom.window,{act}=w.fixture,layout=layOut(w);
  let r;await act(async()=>{r=w.fixture.mount({above,below})});
  await layout.frame();
  if(scrolled!==null)await layout.scrollTo(scrolled);
  const row=w.document.querySelector('[data-testid="row"]');
  t.after(async()=>{try{await act(async()=>r.unmount());assert.deepEqual(dom.blocked,[])}finally{dom.close()}});
  return{w,act,layout,row,viewport:()=>w.fixture.viewport(),panel:()=>w.document.querySelector('[data-testid="panel"]')!==null,
    grows(px){const element=w.document.querySelector('[data-testid="above"]');element.dataset.h=Number(element.dataset.h)+px},
    tap:()=>act(async()=>row.click()),
    top:()=>layout.at(row)};
}

test('toggling a row while scrolled up keeps it where the reader tapped it',async t=>{
  const f=await conversation(t);
  assert.equal(f.top(),100);
  // The panel mounts and layout above moves with it; more settles a few frames later.
  f.w.onToggle=()=>f.grows(120);
  await f.tap();
  await f.layout.frame();
  assert.equal(f.panel(),true);
  assert.equal(f.top(),100,'row must stay at its viewport position');
  f.grows(30);
  await f.layout.frames(200);
  assert.equal(f.top(),100);
  assert.equal(f.layout.top,350);
});

test('collapsing keeps the row in place too',async t=>{
  const f=await conversation(t);
  await f.tap();
  await f.layout.frame();
  assert.equal(f.panel(),true);
  f.w.onToggle=()=>f.grows(-80);
  await f.tap();
  await f.layout.frame();
  assert.equal(f.panel(),false);
  assert.equal(f.top(),100);
});

// What opens fits above the composer, so there is no reason to move anything.
for(const [where,scrolled] of [['at the end',null],['a little above the end',1440]]){
  test(`${where}, toggling a disclosure keeps the trigger pinned under the thumb`,async t=>{
    const f=await conversation(t,{above:1660,below:400,scrolled});
    assert.equal(f.viewport().isFollowing(),scrolled===null);
    const before=f.top();
    await f.tap();
    f.grows(120);
    await f.layout.frame();
    assert.equal(f.viewport().isFollowing(),false,'expanding opens downward instead of flinging the button up');
    assert.equal(f.top(),before,'tapped button stays pinned at the same viewport offset');
    await f.layout.frames(700);
    assert.equal(f.top(),before);
  });
}

test('the reader scrolling takes the position back from the hold',async t=>{
  const f=await conversation(t);
  await f.tap();
  await f.layout.scrollTo(f.layout.top-60);
  assert.equal(f.top(),160);
  f.grows(120);
  await f.layout.frames(100);
  assert.equal(f.top(),160,'a hold must never fight a reader who is scrolling');
});

const pillCode=await bundleDomFixture(`
 import {createElement as h,act} from ${reactPath};
 import {createRoot} from ${domPath};
 import {ThumbNav} from ${JSON.stringify(resolve(root,'web/src/app/chat/ThumbNav.tsx'))};
 const state={messages:[],sessionPath:'/synthetic',historyCursor:null,loadingEarlier:false,evictedBottom:0};
 const store={getState:()=>state,subscribe:()=>()=>{}};
 window.fixture={act,state,mount:()=>{
  window.atBottom=false;
  const scroller=document.createElement('div');scroller.className='chat-scroll';
  Object.defineProperties(scroller,{scrollHeight:{get:()=>window.contentHeight??1000},clientHeight:{value:200}});
  scroller.append(document.createElement('div'));
  scroller.scrollTop=100;document.body.append(scroller);window.scroller=scroller;
  const r=createRoot(document.getElementById('root'));
  const props={controller:{getStore:()=>store},messageCount:0,hidden:false};
  window.render=(patch={})=>{Object.assign(props,patch);r.render(h(ThumbNav,props))};
  window.render();return r;
 }};
`,[{name:'synthetic-scroll-context',resolveId:id=>id==='@/components/ai-elements/transcript-viewport'?'\0viewport':id==='@/components/ai-elements/navigation-ownership'?'\0ownership':null,
 load:id=>id==='\0viewport'?'export const NEAR_BOTTOM_PX=70;export const useTranscriptViewport=()=>({following:window.atBottom,nearBottom:window.atBottom,follow:async()=>true,release(){},hold(el){window.landed=el.dataset.entryId;return{done:Promise.resolve()}},scrollRef:{get current(){return window.scroller}}})':id==='\0ownership'?'const isActive=()=>false,setActive=()=>{};export const useNavigationOwnership=()=>({isActive,setActive})':null}]);

async function pill(t){
  const dom=createDomFixture(pillCode),w=dom.window,{act}=w.fixture;
  // Driven by hand: it fires only for what the component asked to watch, as a browser does.
  const observers=[];
  w.ResizeObserver=class{constructor(cb){this.cb=cb;this.targets=[];observers.push(this)}observe(target){this.targets.push(target)}unobserve(){}disconnect(){this.targets=[]}};
  let r;await act(async()=>{r=w.fixture.mount()});
  t.after(async()=>{try{await act(async()=>r.unmount());assert.deepEqual(dom.blocked,[])}finally{dom.close()}});
  const button=()=>w.document.querySelector('[data-testid="jump-next"]');
  const nav=()=>w.document.querySelector('[data-testid="jump-nav"]');
  return{w,act,button,nav,
    label:()=>w.document.querySelector('[data-testid="latest-messages-count"]')?.textContent.trim()??'',
    arrive:count=>act(async()=>w.render({messageCount:count})),
    // A streamed token replaces the message objects without adding a message.
    stream:async tokens=>{for(let i=0;i<tokens;i++)await act(async()=>{w.fixture.state.messages=[{id:'a',role:'assistant',text:'x'.repeat(i)}];w.render()})},
    scrollTo:(atBottom,top)=>act(async()=>{w.atBottom=atBottom;w.scroller.scrollTop=top;w.render()}),
    // The reply grows under a reader who has not moved: no scroll event, no scroller resize.
    growTo:height=>act(async()=>{w.contentHeight=height;for(const o of observers)if(o.targets.includes(w.scroller.firstElementChild))o.cb([])})};
}

test('the button is a bare jump until something new arrives',async t=>{
  const p=await pill(t);
  assert.equal(p.label(),'');
  assert.equal(p.button().getAttribute('aria-label'),'Jump to latest');
  assert.equal(p.nav().getAttribute('aria-hidden'),'false');
});

test('Down waits until the end is more than half a viewport plus the composer away',async t=>{
  const p=await pill(t);
  // 1000 tall, 200 viewport, 112px composer fallback: shown beyond 212px from the end.
  await p.scrollTo(false,700);
  assert.equal(p.nav().getAttribute('aria-hidden'),'true','100px from the end is still reading the last lines');
  await p.scrollTo(false,500);
  assert.equal(p.nav().getAttribute('aria-hidden'),'false');
});

test('Down appears when the reply grows past the threshold under a reader who has not moved',async t=>{
  const p=await pill(t);
  await p.scrollTo(false,700);
  assert.equal(p.nav().getAttribute('aria-hidden'),'true','100px from the end, inside the threshold');
  await p.growTo(1500);
  assert.equal(p.nav().getAttribute('aria-hidden'),'false','600px from the end now; no scroll happened to say so');
});

test('the count follows new messages, not streamed tokens',async t=>{
  const p=await pill(t);
  await p.arrive(1);
  assert.equal(p.label(),'1 new');
  await p.stream(25);
  assert.equal(p.label(),'1 new','25 token updates are still one message');
  await p.arrive(3);
  assert.equal(p.label(),'3 new');
  assert.equal(p.button().getAttribute('aria-label'),'Jump to latest, 3 new');
  assert.ok(p.button().className.includes('size-11'),'the 44px round target stays');
});

test('the count resets when the reader returns to the bottom',async t=>{
  const p=await pill(t);
  await p.arrive(2);
  assert.equal(p.label(),'2 new');
  await p.scrollTo(true,800);
  assert.equal(p.nav().getAttribute('aria-hidden'),'true','faded out at the live edge');
  assert.equal(p.button().tabIndex,-1);
  await p.scrollTo(false,100);
  assert.equal(p.label(),'','what was seen at the bottom is not new when the reader leaves again');
  await p.arrive(3);
  assert.equal(p.label(),'1 new');
});

test('arrivals while the reader is at the bottom are not unseen',async t=>{
  const p=await pill(t);
  await p.scrollTo(true,800);
  await p.arrive(4);
  await p.scrollTo(false,100);
  assert.equal(p.label(),'');
});

test('Catch up lands at the first new held reply, not the latest, and ignores a prepend',async t=>{
  const p=await pill(t);
  const {w}=p;
  const scroller=w.scroller;
  const append=async ids=>{
    w.fixture.state.messages=ids.map(id=>({id,role:'assistant',sourceEntryId:id}));
    scroller.firstElementChild.replaceChildren(...ids.map((id,i)=>{
      const row=w.document.createElement('div');row.dataset.entryId=id;
      row.getBoundingClientRect=()=>({top:i*120+20});return row;
    }));
    await p.arrive(ids.length);
  };
  await append(['a']);await append(['older','a']);
  assert.equal(w.document.querySelector('[data-testid="catch-up"]'),null);
  await append(['older','a','first','second','last']);
  const catchUp=w.document.querySelector('[data-testid="catch-up"]');
  assert.ok(catchUp);
  assert.equal(p.button().getAttribute('aria-label'),'Jump to latest, 3 new');
  await p.act(async()=>catchUp.click());
  assert.equal(w.landed,'first');
  assert.equal(w.document.querySelector('[data-testid="catch-up"]'),null);
  assert.equal(p.button().getAttribute('aria-label'),'Jump to latest');
});
