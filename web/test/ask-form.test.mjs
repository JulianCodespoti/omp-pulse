import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const require=createRequire(resolve(root,'web/package.json'));
// omp >= 19: the `ask` tool is ONE `form` dialog (`extension_ui_request` with
// `html`), answered with `data` by control name. These drive the real sheet.
const code=await bundleDomFixture(`
 import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
 import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
 import {ExtensionDialogSheet} from ${JSON.stringify(resolve(root,'web/src/app/chat/ExtensionDialogSheet.tsx'))};
 import {createOmpStore} from ${JSON.stringify(resolve(root,'web/src/runtime/omp-store.ts'))};
 import {reduceExtensionUiRequest,EMPTY_EXTENSION_DIALOGS} from ${JSON.stringify(resolve(root,'web/src/runtime/extension-dialogs.ts'))};
 const store=createOmpStore(),requests=[];
 const controller={getStore:()=>store,answerExtensionDialog:(id,response,path)=>new Promise((resolve,reject)=>requests.push({id,response,path,resolve,reject}))};
 window.fixture={act,requests,store,show:(path,request)=>store.setState({sessionPath:path,extensionDialogs:reduceExtensionUiRequest(EMPTY_EXTENSION_DIALOGS,request,0)}),mount(){const r=createRoot(document.getElementById('root'));r.render(h(ExtensionDialogSheet,{controller}));return ()=>r.unmount()}};
`);
const HTML=`<form>
<script>window.pwned=1</script>
<p>Deploy plan for <strong>staging</strong></p>
<table><tr><th>Env</th><th>Risk</th></tr><tr><td>staging</td><td>low</td></tr></table>
<img src="https://evil.invalid/x.png" alt="Topology" onerror="window.pwned=1">
<svg onload="window.pwned=1" aria-label="Diagram"><title>Rollout</title><script>window.pwned=1</script></svg>
<fieldset><legend>Which database?</legend>
<label><input type=radio name=db value=pg>Postgres</label>
<label><input type=radio name=db value=sqlite checked>SQLite</label></fieldset>
<fieldset><legend>Extras</legend>
<label><input type=checkbox name=extras value=auth>Auth</label>
<label><input type=checkbox name=extras value=cache>Cache</label></fieldset>
<label>Replicas <input type=number name=replicas value=2 min=1 max=5 onfocus="window.pwned=1" style="background:url(https://evil.invalid/b.png)"></label>
<label>Notes <textarea name=notes>hi</textarea></label>
<input type=hidden name=token value=abc>
<booldeck yes="Ship" no="Hold"><card name=go><p>Ship it?</p></card></booldeck>
</form>`;
const form=(extra={})=>({id:'f1',method:'form',html:HTML,pulseAskCall:'ask-1',...extra});
async function fixture(t,request=form()){
 const dom=createDomFixture(code),w=dom.window,{act,requests,store}=w.fixture;let unmount;
 w.Element.prototype.getAnimations=()=>[];w.Element.prototype.scrollIntoView=()=>{};
 await act(async()=>{w.fixture.show('/a',request);unmount=w.fixture.mount()});
 t.after(async()=>{try{await act(async()=>unmount());assert.deepEqual(dom.blocked,[])}finally{dom.close()}});
 const all=id=>[...w.document.querySelectorAll(`[data-testid="${id}"]`)];
 const el=id=>all(id)[0]??null;
 const setValue=(node,value)=>{const proto=node.tagName==='TEXTAREA'?w.HTMLTextAreaElement:w.HTMLInputElement;Object.getOwnPropertyDescriptor(proto.prototype,'value').set.call(node,value);node.dispatchEvent(new w.Event('input',{bubbles:true}))};
 const byText=(id,text)=>all(id).find(node=>node.textContent.trim()===text);
 return {w,act,requests,store,el,all,byText,click:node=>act(async()=>node.click()),type:(node,value)=>act(async()=>setValue(node,value))};
}
const submitted=f=>JSON.stringify(f.requests[0].response);

test('an ask form is drawn from context to controls and submits typed data by name',async t=>{
 const f=await fixture(t);
 const text=f.el('extension-dialog-form').textContent;
 for(const needed of ['Deploy plan for staging','Env','Risk','low','Which database?','Postgres','SQLite','Auth','Cache','Replicas','Ship it?'])assert.ok(text.includes(needed),needed);
 assert.equal(f.el('extension-dialog-stop').textContent.trim(),'Stop turn','cancelling the ask aborts the turn');
 // Untouched, the form submits what the markup preselected plus hidden values.
 await f.click(f.byText('extension-dialog-form-option','Postgres'));
 await f.click(f.byText('extension-dialog-form-option','Auth'));
 await f.click(f.byText('extension-dialog-form-option','Cache'));
 const [replicas,notes]=f.all('extension-dialog-form-input');
 await f.type(replicas,'4');await f.type(notes,'blue/green');
 await f.click(f.el('extension-dialog-form-card-yes'));
 await f.click(f.el('extension-dialog-submit'));
 assert.equal(f.requests.length,1);assert.equal(f.requests[0].id,'f1');
 assert.equal(submitted(f),JSON.stringify({data:{token:'abc',db:'pg',extras:['auth','cache'],replicas:4,notes:'blue/green',go:true}}));
});

test('defaults submit as marked; a typed Other replaces a single choice; a swiped card can be skipped again',async t=>{
 const f=await fixture(t);
 const [dbOther]=f.all('extension-dialog-form-other');
 await f.type(dbOther,'  MariaDB ');
 assert.equal(f.byText('extension-dialog-form-option','SQLite').getAttribute('aria-checked'),'false');
 await f.click(f.el('extension-dialog-form-card-no'));
 assert.equal(f.el('extension-dialog-form-card-no').getAttribute('aria-pressed'),'true');
 await f.click(f.el('extension-dialog-form-card-no'));
 await f.click(f.el('extension-dialog-submit'));
 assert.equal(submitted(f),JSON.stringify({data:{token:'abc',db:'MariaDB',extras:[],replicas:2,notes:'hi'}}));
});

test('answers survive hiding the sheet and nothing from the markup is activated',async t=>{
 const f=await fixture(t);
 await f.type(f.all('extension-dialog-form-input')[1],'keep me');
 await f.click(f.el('sheet-close'));
 await f.act(async()=>f.w.dispatchEvent(new f.w.Event('extension-dialog:show')));
 assert.equal(f.all('extension-dialog-form-input')[1].value,'keep me');
 // Only allowlisted tags and attributes reach the page; no script, picture or style from the agent.
 const root=f.el('extension-dialog-form');
 const tags=new Set([...root.querySelectorAll('*')].map(node=>node.localName));
 const allowed=new Set(['div','section','p','span','strong','em','code','mark','ul','ol','li','pre','table','tbody','tr','td','button','input','textarea','svg','path']);
 assert.deepEqual([...tags].filter(tag=>!allowed.has(tag)),[]);
 assert.equal(root.querySelectorAll('img,script,iframe,style,link').length,0,'a remote picture is never requested');
 const attrs=new Set([...root.querySelectorAll('*')].flatMap(node=>[...node.attributes].map(attr=>attr.name)));
 assert.deepEqual([...attrs].filter(name=>/^on/.test(name)||name==='style'||name==='src'||name==='href'),[]);
 assert.equal(f.w.pwned,undefined);
 assert.ok(root.textContent.includes('Picture: Topology'));
});

test('a form raised outside an ask says Skip question and cancels without stopping anything else',async t=>{
 const f=await fixture(t,form({pulseAskCall:undefined}));
 assert.equal(f.el('extension-dialog-skip').textContent.trim(),'Skip question');
 await f.click(f.el('extension-dialog-skip'));
 assert.equal(submitted(f),JSON.stringify({cancelled:true}));
});

test('an empty form reply is never invented: a form with no markup is not drawn as a question',async t=>{
 const f=await fixture(t,form({html:'   '}));
 assert.equal(f.el('extension-dialog')===null,true);
});

const html2=`<form>
<label>Code <input type=text name=code pattern="(a+)+$" value="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!"></label>
<fieldset><legend>Tools</legend>
<label><input type=checkbox name=tools value=lint>Lint</label>
<label><input type=checkbox name=tools value=fmt disabled>Format</label>
<label><input type=checkbox name=tools value=test>Test</label></fieldset>
<fieldset><legend>Size</legend>
<label><input type=radio name=size value=s checked>Small</label>
<label><input type=radio name=size value=l checked>Large</label></fieldset>
<label><input type=checkbox name=agree value=yes>I agree</label>
<label>Region <select name=region multiple><option value=eu>EU</option></select></label>
</form>`;

test('a pattern is shown as help and never run; Other cannot repeat or revive an option value',async t=>{
 const f=await fixture(t,{id:'f2',method:'form',html:html2});
 assert.ok(f.el('extension-dialog-form-pattern').textContent.includes('(a+)+$'));
 // A single checkbox and a one-option multi-select offer no free-text Other; groups of two or more do.
 assert.equal(f.all('extension-dialog-form-other').length,2);
 // Two radios marked checked: one answer, the first.
 assert.equal(f.byText('extension-dialog-form-option','Small').getAttribute('aria-checked'),'true');
 assert.equal(f.byText('extension-dialog-form-option','Large').getAttribute('aria-checked'),'false');
 const [toolsOther]=f.all('extension-dialog-form-other');
 await f.click(f.byText('extension-dialog-form-option','Lint'));
 await f.type(toolsOther,'lint');
 assert.equal(f.el('extension-dialog-form-other-note').textContent.includes('counts as that option'),true);
 await f.click(f.byText('extension-dialog-form-option','EU'));
 await f.click(f.el('extension-dialog-submit'));
 const data=JSON.parse(submitted(f)).data;
 assert.deepEqual(data.tools,['lint'],'Lint once, not twice');
 assert.equal(data.size,'s');
 assert.equal('agree' in data,false,'an unchecked single checkbox is left out');
 assert.equal(data.region,'eu','a one-option multi-select answers as one value, not a list, as omp reads it');
});

test('a typed Other equal to a disabled option is not sent',async t=>{
 const f=await fixture(t,{id:'f2',method:'form',html:html2});
 await f.type(f.all('extension-dialog-form-other')[0],'fmt');
 assert.equal(f.el('extension-dialog-form-other-note').textContent.includes('not available'),true);
 await f.click(f.el('extension-dialog-submit'));
 assert.deepEqual(JSON.parse(submitted(f)).data.tools,[]);
});
