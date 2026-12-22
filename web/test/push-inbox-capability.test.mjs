import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const src=p=>JSON.stringify(resolve(root,'web/src',p));
const code=await bundleDomFixture(`
import {subscribePush,syncPushInboxCapability} from ${src('platform/push.ts')};
window.api={subscribePush,syncPushInboxCapability};
`);
// The page asks the ACTIVE worker over a MessageChannel; `answer` is the version
// that worker says it speaks (none ignores the question, like a worker that
// predates it).
function page(t,{answer}){
  const dom=createDomFixture(code),w=dom.window;
  t.after(()=>dom.close());
  const posts=[];
  class Channel{constructor(){const a={onmessage:null,close(){}},b={postMessage:data=>w.setTimeout(()=>a.onmessage?.({data}),0)};this.port1=a;this.port2=b}}
  w.MessageChannel=Channel;
  const subscription={endpoint:'https://push.test/e1',toJSON:()=>({endpoint:'https://push.test/e1',keys:{p256dh:'p',auth:'a'}})};
  const active={postMessage(message,[port]){if(answer!==undefined)port.postMessage({inboxVersion:answer})}};
  const registration={active,pushManager:{getSubscription:async()=>subscription,subscribe:async()=>subscription}};
  Object.defineProperty(w.navigator,'serviceWorker',{configurable:true,value:{getRegistration:async()=>registration,ready:Promise.resolve(registration)}});
  w.PushManager=class{};
  Object.defineProperty(w,'isSecureContext',{configurable:true,value:true});
  w.Notification={permission:'granted',requestPermission:async()=>'granted'};
  w.fetch=async(url,init)=>{
    if(String(url).endsWith('/api/push/vapid-public-key'))return new Response(JSON.stringify({ok:true,publicKey:'AAAA'}));
    posts.push({url:String(url),body:JSON.parse(init.body)});return new Response(JSON.stringify({ok:true}));
  };
  return {w,posts};
}
const subscribed=p=>p.posts.filter(x=>x.url.endsWith('/api/push/subscribe')).map(x=>x.body);
// A page and its worker can be of different age. The daemon was then told that
// the worker could take no silent clears at all.
test('subscribing passes on the version that the active worker answers',async t=>{
  for(const answer of [1,2,3]){
    const p=page(t,{answer});
    await p.w.api.subscribePush();
    assert.equal(subscribed(p)[0].inboxVersion,answer);
    assert.equal(subscribed(p)[0].subscription.endpoint,'https://push.test/e1');
  }
});
test('an older active worker, a silent one or a wrong answer never gets silent clears',async t=>{
  for(const answer of [undefined,0,'2',null]){
    const p=page(t,{answer});
    await p.w.api.subscribePush();
    assert.equal('inboxVersion' in subscribed(p)[0],false,answer);
  }
});
test('a launch re-states the capability without asking for permission or creating a subscription',async t=>{
  const p=page(t,{answer:2});
  await p.w.api.syncPushInboxCapability();
  assert.equal(subscribed(p).length,1);
  assert.equal(subscribed(p)[0].inboxVersion,2);
  const denied=page(t,{answer:2});
  denied.w.Notification.permission='default';
  await denied.w.api.syncPushInboxCapability();
  assert.equal(subscribed(denied).length,0);
});
