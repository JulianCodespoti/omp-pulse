import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const src=p=>JSON.stringify(resolve(root,'web/src',p));
const code=await bundleDomFixture(`
import {subscribePush,syncPushInboxCapability} from ${src('platform/push.ts')};
window.api={subscribePush,syncPushInboxCapability};
`);
// The page asks the ACTIVE worker over a MessageChannel; `answer` is what that
// worker does with the question ("old" ignores it, like a worker that predates it).
function page(t,{answer}){
  const dom=createDomFixture(code),w=dom.window;
  t.after(()=>dom.close());
  const posts=[];
  class Channel{constructor(){const a={onmessage:null,close(){}},b={postMessage:data=>w.setTimeout(()=>a.onmessage?.({data}),0)};this.port1=a;this.port2=b}}
  w.MessageChannel=Channel;
  const subscription={endpoint:'https://push.test/e1',toJSON:()=>({endpoint:'https://push.test/e1',keys:{p256dh:'p',auth:'a'}})};
  const active={postMessage(message,[port]){if(answer==='new')port.postMessage({inboxVersion:1});else if(answer==='wrong')port.postMessage({inboxVersion:9})}};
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
test('subscribing says inbox v1 only when the active worker answers it',async t=>{
  const fresh=page(t,{answer:'new'});
  await fresh.w.api.subscribePush();
  assert.equal(subscribed(fresh)[0].inboxVersion,1);
  assert.equal(subscribed(fresh)[0].subscription.endpoint,'https://push.test/e1');
});
test('an older active worker, a silent one or a wrong answer never gets silent clears',async t=>{
  for(const answer of ['old','wrong']){
    const p=page(t,{answer});
    await p.w.api.subscribePush();
    assert.equal('inboxVersion' in subscribed(p)[0],false,answer);
  }
});
test('a launch re-states the capability without asking for permission or creating a subscription',async t=>{
  const p=page(t,{answer:'new'});
  await p.w.api.syncPushInboxCapability();
  assert.equal(subscribed(p).length,1);
  assert.equal(subscribed(p)[0].inboxVersion,1);
  const denied=page(t,{answer:'new'});
  denied.w.Notification.permission='default';
  await denied.w.api.syncPushInboxCapability();
  assert.equal(subscribed(denied).length,0);
});
