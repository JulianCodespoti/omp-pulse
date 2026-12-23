import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';

const code=await bundleDomFixture(`
import {readNotificationAccess} from ${JSON.stringify(resolve(root,'web/src/app/settings/notification-access.ts'))};
window.fixture={readNotificationAccess};
`);

/** What a browser over HTTPS answers, given its permission and what the computer says. */
async function access(t,permission,status){
  const dom=createDomFixture(code),w=dom.window;
  t.after(()=>dom.close());
  const has=(object,name,value)=>Object.defineProperty(object,name,{configurable:true,value});
  has(w,'isSecureContext',true);has(w,'PushManager',class{});has(w,'Notification',{permission});
  has(w.navigator,'serviceWorker',{});
  w.fetch=async path=>{assert.equal(path,'/api/push/status');return status()};
  return JSON.parse(JSON.stringify(await w.fixture.readNotificationAccess()));
}
const says=body=>()=>({ok:true,json:async()=>body});

// Unpairing ends the subscription and leaves the browser's permission, so the
// same browser paired again got no alerts and nothing offered them.
test('a browser that paired again is offered notifications, though it allowed them before',async t=>{
  assert.deepEqual(await access(t,'granted',says({subscribed:false})),{available:true,on:false,blocked:false});
});

test('a browser that gets alerts is not asked',async t=>{
  assert.deepEqual(await access(t,'granted',says({subscribed:true})),{available:false,on:true,blocked:false});
});

for(const [what,status] of [['refuses to say',()=>({ok:false})],['cannot be reached',()=>{throw new Error('offline')}]])
  test(`a browser is not asked on a guess when the computer ${what}`,async t=>{
    assert.deepEqual(await access(t,'granted',status),{available:false,on:false,blocked:false});
  });
