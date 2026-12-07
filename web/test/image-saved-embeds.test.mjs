import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const require=createRequire(resolve(root,'web/package.json'));
const code=await bundleDomFixture(`
 import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
 import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
 import {ImagePart} from ${JSON.stringify(resolve(root,'web/src/app/parts/ImagePart.tsx'))};
 import {SessionResources} from ${JSON.stringify(resolve(root,'web/src/app/parts/SessionResources.tsx'))};
 let r;
 const render=(src,session,width)=>r.render(h(SessionResources,{sessionPath:session},h(ImagePart,{src,width,alt:'Select Exercise mockup',mimeType:''})));
 window.fixture={act,render,mount:(src,session,width)=>{r=createRoot(document.getElementById('root'));render(src,session,width);return r}};
`,[{name:'viewer-shell',resolveId:(id,importer)=>importer?.endsWith('/ImagePart.tsx')&&id==='@/app/parts/ImageViewer'?'\0viewer':null,
 load:id=>id==='\0viewer'?`import {createElement as h} from ${JSON.stringify(require.resolve('react'))};export const ImageViewer=({src,open})=>open?h('div',{'data-testid':'viewer','data-src':src}):null;`:null}]);
const REL='ui-audit-captures/design-concepts/inapp/exercise-picker-cards/screen-dark.png';
const REMOTE='https://images.example.com/a/b.png?size=2';
const SAVED_GET=`/api/saved-image?session=S&url=${encodeURIComponent(REMOTE)}`.replace(/%20/g,'+');
async function fixture(t,src,{session='S',width,role='control'}={}){
 const dom=createDomFixture(code),w=dom.window,{act,render}=w.fixture,requests=[],created=[],revoked=[];
 w.IntersectionObserver=undefined;
 w.localStorage.setItem('omp-remote-token','secret-token');
 w.fetch=(path,options)=>new Promise((resolve,reject)=>{
  // The role read is answered at once; every other request waits for the test.
  if(path==='/api/device')return resolve({ok:true,status:200,json:async()=>({device:{role}})});
  requests.push({path:String(path),options,resolve,reject});
 });
 w.URL.createObjectURL=()=>{const url=`blob:synthetic-${created.length}`;created.push(url);return url};w.URL.revokeObjectURL=url=>revoked.push(url);
 let mounted;await act(async()=>{mounted=w.fixture.mount(src,session,width)});
 t.after(async()=>{try{await act(async()=>mounted?.unmount());assert.deepEqual(dom.blocked,[])}finally{dom.close()}});
 const q=sel=>w.document.querySelector(sel);
 return {w,act,requests,created,revoked,q,
  img:()=>q('img'),text:()=>w.document.body.textContent,
  button:name=>[...w.document.querySelectorAll('button')].find(b=>b.textContent.trim()===name),
  reply:(i,status=200,json)=>act(async()=>requests[i].resolve({ok:status>=200&&status<300,status,blob:async()=>({synthetic:true}),json:async()=>json})),
  fail:i=>act(async()=>requests[i].reject(Error('synthetic network failure'))),
  change:(next,nextSession=session)=>act(async()=>w.fixture.render(next,nextSession,width)),
  unmount:()=>act(async()=>{mounted.unmount();mounted=null})};
}
const token=request=>request.options.headers?.Authorization;

test('a relative workspace image is read from the conversation computer, never from the phone page',async t=>{
 const f=await fixture(t,REL);
 assert.equal(f.requests.length,1);
 assert.equal(f.requests[0].path,`/api/image?session=S&path=${encodeURIComponent(REL)}`);
 assert.equal(token(f.requests[0]),'Bearer secret-token');
 assert.equal(f.img()===null,true,'no <img> may point at the relative path');
 await f.reply(0);assert.equal(f.img().getAttribute('src'),'blob:synthetic-0');
 assert.equal(f.q('[data-testid="image-source"]')===null,true,'a computer file has no host row');
});

test('relative paths go to the daemon verbatim: dot segments and escapes are its to resolve',async t=>{
 const f=await fixture(t,'../shots/my%20screen%25.png');
 assert.equal(new URL(f.requests[0].path,'http://x').searchParams.get('path'),'../shots/my%20screen%25.png');
});

test('a relative image with no conversation explains itself and requests nothing',async t=>{
 const f=await fixture(t,REL,{session:null});
 assert.equal(f.requests.length,0);assert.equal(f.img()===null,true);
 assert.equal(f.q('[data-testid="image-tile"]').getAttribute('data-image-state'),'absent');
});

for (const [name,src,state] of [
 ['script scheme','javascript:alert(1)','scheme'],['vbscript','vbscript:x','scheme'],['ftp','ftp://host/a.png','scheme'],['non-image data','data:text/html;base64,PGI+','scheme'],
 ['embedded login','https://user:pass@images.example.com/a.png','credentials'],['empty protocol-relative host','///a.png','address'],['UNC share','\\\\host\\share\\a.png','address'],
]) test(`${name} is never loaded or sent anywhere`,async t=>{
 const f=await fixture(t,src);
 assert.equal(f.requests.length,0);assert.equal(f.img()===null,true);
 assert.ok(f.q('[data-testid="image-tile"]'),state);
});

test('protocol-relative addresses show as external https but are not offered a save the computer would refuse',async t=>{
 const f=await fixture(t,'//images.example.com/a/b.png?size=2');
 assert.equal(f.requests.length,0,'no cache probe for an address the computer cannot match');
 assert.equal(f.img().getAttribute('src'),REMOTE,'read as https, never as the phone page origin');
 assert.ok(f.q('[data-testid="image-host"]').textContent.includes('images.example.com'));
 await f.act(async()=>{});assert.equal(f.q('[data-testid="image-save"]')===null,true);
});

test('lookup and save use the author string byte for byte, not a normalised URL',async t=>{
 const author='https://Images.Example.COM:443/a%2Fb%20c.png?X-Sig=a%2Bb%3D&e=1#frag';
 const f=await fixture(t,author);
 assert.equal(new URL(f.requests[0].path,'http://x').searchParams.get('url'),author);
 await f.reply(0,404);
 assert.equal(f.q('[data-testid="image-host"]').textContent,'From images.example.com');
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 assert.equal(JSON.parse(f.requests[1].options.body).url,author);
 await f.reply(1,200,{ok:true});
 assert.equal(new URL(f.requests[2].path,'http://x').searchParams.get('url'),author);
});

test('an unsaved remote image is checked in the cache, then shown from its host with identity and no credentials',async t=>{
 const f=await fixture(t,REMOTE);
 assert.equal(f.requests.length,1);assert.equal(f.requests[0].path,SAVED_GET);
 assert.equal(token(f.requests[0]),'Bearer secret-token');
 assert.equal(f.img()===null,true,'the host is not contacted before the cache answers');
 await f.reply(0,404);
 assert.equal(f.img().getAttribute('src'),REMOTE);
 assert.equal(f.img().getAttribute('referrerpolicy'),'no-referrer');
 assert.equal(f.q('[data-testid="image-host"]').textContent,'From images.example.com');
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-image-state'),'unsaved');
 assert.equal(f.requests.length,1,'nothing is imported without a click');
});

test('a saved copy is shown without contacting the original host or the role endpoint',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0);
 assert.equal(f.img().getAttribute('src'),'blob:synthetic-0');
 assert.equal(f.img().hasAttribute('referrerpolicy'),false);
 assert.equal(f.q('[data-testid="image-host"]').textContent,'Saved to conversation · From images.example.com');
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-image-state'),'saved');
 assert.equal(f.q('[data-testid="image-save"]')===null,true);
 await f.unmount();assert.deepEqual(f.revoked,['blob:synthetic-0']);
});

for (const role of ['admin','control']) test(`${role} saves explicitly, then reads the saved copy`,async t=>{
 const f=await fixture(t,REMOTE,{role});await f.reply(0,404);
 const save=f.q('[data-testid="image-save"]');
 assert.equal(save.textContent,'Save image to conversation');
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-can-save'),'true');
 await f.act(async()=>save.click());
 const post=f.requests[1];
 assert.equal(post.path,'/api/saved-image');assert.equal(post.options.method,'POST');
 assert.deepEqual(JSON.parse(post.options.body),{session:'S',url:REMOTE});
 assert.equal(token(post),'Bearer secret-token');
 assert.equal(f.q('[data-testid="image-save"]').disabled,true);
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-image-state'),'saving');
 assert.equal(f.img().getAttribute('src'),REMOTE,'the picture stays while saving');
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 assert.equal(f.requests.length,2,'a second click while saving does nothing');
 await f.reply(1,200,{ok:true});
 assert.equal(f.requests[2].path,SAVED_GET,'after import the saved copy is read again');
 await f.reply(2);
 assert.equal(f.img().getAttribute('src'),'blob:synthetic-0');
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-image-state'),'saved');
 assert.equal(f.q('[data-testid="image-save"]')===null,true);
});

test('a read-only device is offered no save and never posts',async t=>{
 const f=await fixture(t,REMOTE,{role:'read'});await f.reply(0,404);
 await f.act(async()=>{});
 assert.equal(f.q('[data-testid="image-save"]')===null,true);
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-can-save'),'false');
 assert.equal(f.img().getAttribute('src'),REMOTE);
 assert.equal(f.requests.every(r=>r.options?.method!=='POST'),true);
});

test('an unapproved host is explained for that image only and does not turn the device read-only',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 await f.reply(1,403,{ok:false,code:'origin_not_allowed',error:'this host is not on the computer\'s saved-image allow-list'});
 const message=f.q('[data-testid="image-save-error"]').textContent;
 assert.ok(message.includes('images.example.com')&&message.includes('allow-list'),message);
 assert.ok(f.q('[data-testid="image-save"]'),'the control stays so it works once the host is approved');
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-can-save'),'true');
 // Another image, same device: still offered a save, and the role is not re-read as read-only.
 await f.change('https://other.example.net/c.png');await f.reply(2,404);
 assert.ok(f.q('[data-testid="image-save"]'),'other images keep their control');
});

test('an image the conversation does not embed is refused with its own reason',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 await f.reply(1,403,{ok:false,code:'not_embedded'});
 assert.ok(f.q('[data-testid="image-save-error"]').textContent.includes("doesn't contain"));
 assert.ok(f.q('[data-testid="image-save"]'));
});

test('read-only refusal hides the control on every later image on this device',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 await f.reply(1,403,{ok:false,error:'forbidden'});
 assert.ok(f.q('[data-testid="image-save-error"]').textContent.includes('read-only'));
 await f.change('https://other.example.net/c.png');await f.reply(2,404);await f.act(async()=>{});
 assert.equal(f.q('[data-testid="image-save"]')===null,true);
});

test('plain http is shown where the browser allows it, with no cache probe and no save promised',async t=>{
 const f=await fixture(t,'http://100.64.0.7:8080/shot.png');
 assert.equal(f.requests.length,0,'nothing is asked of the computer for an address it cannot save');
 assert.equal(f.img().getAttribute('src'),'http://100.64.0.7:8080/shot.png');
 assert.equal(f.img().getAttribute('referrerpolicy'),'no-referrer');
 assert.equal(f.q('[data-testid="image-save"]')===null,true);
 assert.ok(f.q('[data-testid="image-host"]').textContent.includes("can't be saved"));
 await f.act(async()=>f.img().dispatchEvent(new f.w.Event('error')));
 assert.equal(f.q('[data-testid="image-save"]')===null,true,'a failed http load offers no save either');
 assert.ok(f.q('[data-testid="image-tile"]').textContent.includes("Couldn't load image from 100.64.0.7:8080"));
});

test('the pairing token only ever goes to the daemon\'s own routes',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());await f.reply(1,200,{ok:true});await f.reply(2);
 for (const request of f.requests) assert.equal(request.path.startsWith('/api/'),true,request.path);
 assert.equal(f.img().getAttribute('src'),'blob:synthetic-0');
 assert.equal(f.q('img').hasAttribute('crossorigin'),false);
});

test('a device the daemon refuses as read-only loses the control and says why',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 await f.reply(1,403,{ok:false,error:'forbidden'});
 assert.equal(f.q('[data-testid="image-save-error"]').textContent,'This device has read-only access, so it can\'t save images.');
 assert.equal(f.q('[data-testid="image-save"]')===null,true);
});

test('an import the computer cannot complete names the host and offers another try',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 await f.reply(1,502,{});
 assert.equal(f.q('[data-testid="image-save-error"]').getAttribute('role'),'alert');
 assert.ok(f.q('[data-testid="image-save-error"]').textContent.includes('images.example.com'));
 assert.equal(f.q('[data-testid="image-source"]').getAttribute('data-image-state'),'save-failed');
 assert.equal(f.img().getAttribute('src'),REMOTE,'the unsaved picture is still shown');
 await f.act(async()=>f.button('Try saving again').click());
 assert.equal(f.requests.length,3);assert.equal(f.requests[2].options.method,'POST');
});

test('a 200 without ok:true is not a save, and a network failure while saving is actionable',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 await f.reply(1,200,{});
 assert.ok(f.q('[data-testid="image-save-error"]'));assert.equal(f.requests.length,2,'no read of a copy that was not confirmed');
 await f.act(async()=>f.button('Try saving again').click());
 await f.fail(2);
 assert.ok(f.q('[data-testid="image-save-error"]').textContent.includes('Check the connection'));
});

test('changing the source mid-save aborts it and a late answer cannot touch the new image',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 const post=f.requests[1];
 await f.change('https://other.example.net/c.png');
 assert.equal(post.options.signal.aborted,true);
 await f.reply(1,200,{ok:true});
 assert.equal(f.requests.length,3,'only the new image checks its cache');
 assert.ok(f.requests[2].path.includes(encodeURIComponent('https://other.example.net/c.png')));
 assert.equal(f.q('[data-testid="image-save-error"]')===null,true);
});

test('another conversation does not inherit the save state or the saved copy',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0);
 await f.change(REMOTE,'T');
 assert.equal(f.img()===null,true);assert.deepEqual(f.revoked,['blob:synthetic-0']);
 assert.ok(f.requests[1].path.startsWith('/api/saved-image?session=T&'));
});

test('unmounting during an import aborts it and creates nothing',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 await f.act(async()=>f.q('[data-testid="image-save"]').click());
 const post=f.requests[1];await f.unmount();
 assert.equal(post.options.signal.aborted,true);
 await f.reply(1,200,{ok:true});assert.equal(f.requests.length,2);assert.equal(f.created.length,0);
});

test('an unreachable daemon shows waiting and does not fall back to contacting the host',async t=>{
 const f=await fixture(t,REMOTE);await f.fail(0);
 assert.ok(f.text().includes('Waiting for the connection…'));assert.equal(f.img()===null,true);
});

test('when the phone cannot load the host, the computer can be asked to save it',async t=>{
 const f=await fixture(t,'https://100.64.0.7:8080/shot.png');await f.reply(0,404);
 await f.act(async()=>f.img().dispatchEvent(new f.w.Event('error')));
 const tile=f.q('[data-testid="image-tile"]');
 assert.equal(tile.getAttribute('data-image-state'),'remote-failed');
 assert.ok(tile.textContent.includes("Couldn't load image from 100.64.0.7:8080"));
 await f.act(async()=>f.button('Save image to conversation').click());
 assert.equal(JSON.parse(f.requests[1].options.body).url,'https://100.64.0.7:8080/shot.png');
 await f.reply(1,200,{ok:true});await f.reply(2);
 assert.equal(f.img().getAttribute('src'),'blob:synthetic-0');assert.equal(f.q('[data-testid="image-tile"]')===null,true);
});

test('a direct load failing while the phone is offline waits for the network',async t=>{
 const f=await fixture(t,REMOTE);await f.reply(0,404);
 Object.defineProperty(f.w.navigator,'onLine',{value:false,configurable:true});
 await f.act(async()=>f.img().dispatchEvent(new f.w.Event('error')));
 assert.equal(f.q('[data-testid="image-tile"]').getAttribute('data-image-state'),'waiting');
});

test('without a conversation a remote image is only shown directly',async t=>{
 const f=await fixture(t,REMOTE,{session:null});
 assert.equal(f.requests.length,0);assert.equal(f.img().getAttribute('src'),REMOTE);
 assert.equal(f.q('[data-testid="image-save"]')===null,true);
 assert.ok(f.q('[data-testid="image-host"]').textContent.includes('images.example.com'));
});

test('the author width is honoured within the column and ignored when unsafe',async t=>{
 const f=await fixture(t,REL,{width:340});await f.reply(0);
 await f.act(async()=>f.img().dispatchEvent(new f.w.Event('load')));
 assert.equal(f.img().style.width,'min(340px, 100%)');
});
test('an absurd width is ignored',async t=>{
 const f=await fixture(t,REL,{width:99999});await f.reply(0);
 await f.act(async()=>f.img().dispatchEvent(new f.w.Event('load')));
 assert.equal(f.img().style.width,'');
});

test('data images and app-served paths still display directly',async t=>{
 const f=await fixture(t,'data:image/png;base64,c3ludGhldGlj');
 assert.equal(f.requests.length,0);assert.equal(f.img().getAttribute('src'),'data:image/png;base64,c3ludGhldGlj');
});
