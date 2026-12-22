import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from '../node_modules/rolldown/dist/index.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const modules = ['domain/message-provenance', 'domain/messages', 'runtime/offline-cache'];
const source = modules.map(name => `export * from ${JSON.stringify(resolve(root, `web/src/${name}.ts`))};`).join('\n');
const build = await rolldown({input: 'provenance-fixture', platform: 'node', plugins: [{
  name: 'provenance-fixture', resolveId: id => id === 'provenance-fixture' ? '\0provenance-fixture' : null,
  load: id => id === '\0provenance-fixture' ? source : null,
}]});
let actual;
try {
  const generated = await build.generate({format: 'esm', codeSplitting: false});
  actual = await import(`data:text/javascript;base64,${Buffer.from(generated.output[0].code).toString('base64')}`);
} finally { await build.close(); }
const { rawAssistantText, getRawAssistantText: raw, withRawAssistantText: sourced,
  withoutRawAssistantText: unsourced, entryToUiMessage: normalize, mergeToolParts,
  applyToolResults, saveTail, loadTail } = actual;
const prefix = 'The answer.';
const fence = '```text\nEXACT\n```';
const aggregate = prefix + fence;
const display = prefix + '\n' + fence;
const text = value => ({type: 'text', text: value});
const wire = (content = [text(prefix), text(fence)], extra = {}) => ({role: 'assistant', responseId: 'r1', content, ...extra});
const ui = (content, id = 'history', extra = {}) => normalize({type: 'message', id, message: wire(content, extra)}, 0);
const live = () => ui([text(aggregate)], 'live:r1');
const tool = {kind: 'tool', callId: 't1', name: 'bash', args: {}, state: 'running'};

// Deliberately retain object/symbol identity at this fake storage seam. This
// proves BOTH public cache boundaries strip metadata themselves, independently
// of real IndexedDB's additional structured-clone removal of symbol keys.
const identityClone = value => value;
function memoryIndexedDb() {
  const stores = new Map();
  const calls = { open: 0, get: 0, put: 0, cursor: 0 };
  let opened = false;
  const database = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore(name, { keyPath }) { stores.set(name, { keyPath, records: new Map() }); },
    deleteObjectStore(name) { stores.delete(name); },
    close() {},
    transaction(name) {
      const table = stores.get(name);
      assert.ok(table, `unexpected object store ${name}`);
      let pending = 0;
      let ended = false;
      const tx = {
        objectStore(requested) {
          assert.equal(requested, name);
          const request = (operation) => {
            assert.equal(ended, false, "request issued after transaction completion");
            const result = {};
            pending++;
            queueMicrotask(() => {
              result.result = operation();
              result.onsuccess?.({ target: result });
              pending--;
              if (pending === 0) {
                ended = true;
                tx.oncomplete?.();
              }
            });
            return result;
          };
          return {
            keyPath: table.keyPath,
            get(key) {
              calls.get++;
              return request(() => identityClone(table.records.get(key)));
            },
            put(value) {
              calls.put++;
              const copied = identityClone(value);
              return request(() => table.records.set(copied[table.keyPath], copied));
            },
            delete(key) { return request(() => table.records.delete(key)); },
            openCursor() {
              calls.cursor++;
              const entries = [...table.records.entries()].sort(([a], [b]) => a.localeCompare(b));
              let index = 0;
              const cursorRequest = {};
              const next = () => {
                const tick = request(() => {
                  const pair = entries[index++];
                  return pair ? {
                    key: pair[0], value: identityClone(pair[1]),
                    continue: next,
                    delete: () => request(() => table.records.delete(pair[0])),
                  } : null;
                });
                tick.onsuccess = () => {
                  cursorRequest.result = tick.result;
                  cursorRequest.onsuccess?.({ target: cursorRequest });
                };
              };
              next();
              return cursorRequest;
            },
          };
        },
        abort() { ended = true; tx.onabort?.(); },
      };
      return tx;
    },
  };
  return {
    calls,
    indexedDB: {
      open(name, version) {
        assert.equal(name, "omp-pulse-offline");
        assert.equal(version, 3);
        calls.open++;
        const request = {};
        queueMicrotask(() => {
          request.result = database;
          if (!opened) { request.onupgradeneeded?.(); opened = true; }
          request.onsuccess?.();
        });
        return request;
      },
    },
    record: (namespace, sessionPath) => identityClone(stores.get("history")?.records.get(`${namespace}:${sessionPath}`)),
    inject(record) { stores.get("history").records.set(record.key, identityClone(record)); },
  };
}
const idb = memoryIndexedDb();
const previousIndexedDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: idb.indexedDB });
after(() => {
  if (previousIndexedDb) Object.defineProperty(globalThis, "indexedDB", previousIndexedDb);
  else delete globalThis.indexedDB;
});

test('normalizer retains exact source independently of fence repairs and omitted blocks', () => {
  for (const omitted of [null, {type:'thinking',thinking:''}, {type:'unknown'}, {type:'toolCall'}, {type:'text',text:7}]) {
    const row = ui([text(prefix), omitted, text(fence)]);
    assert.equal(raw(row), aggregate);
    assert.equal(row.text, display);
    assert.deepEqual(row.parts, [{kind:'text', text:display}]);
  }
  assert.equal(rawAssistantText(wire(' a\n\t ')), ' a\n\t ');
  assert.equal(rawAssistantText(wire([])), '');
  for (const content of [undefined, null, {}, 7]) assert.equal(rawAssistantText({...wire(), content}), null);
  assert.equal(rawAssistantText({role:'user',content:'same'}), null);
});

test('retained thinking tools and images add no raw separator', () => {
  for (const part of [{type:'thinking',thinking:'Inspecting'}, {type:'toolCall',id:'t1',name:'bash'}, {type:'image',data:'blob:sha256:synthetic',mimeType:'image/png'}]) {
    const row = ui([text(prefix),part,text(fence)]);
    assert.equal(raw(row), aggregate);
    assert.equal(row.text, aggregate);
    assert.equal(row.parts.length,3);
  }
});

test('ordinary provenance stores no second raw aggregate and has no JSON surface', () => {
  const row = live(), symbols = Object.getOwnPropertySymbols(row);
  assert.equal(symbols.length,1);
  assert.equal(row[symbols[0]].raw,null);
  assert.equal(raw({...row}), aggregate);
  assert.equal(raw(JSON.parse(JSON.stringify(row))),null);
  assert.equal(raw(structuredClone(row)),null);
  assert.equal(raw({...JSON.parse(JSON.stringify(row)),rawAssistantSource:aggregate,rawText:aggregate}),null);
  assert.equal(raw({...row,[Symbol('raw assistant source')]:row[symbols[0]],...{id:'other'}}),null);
  assert.equal(raw(row),aggregate);
});

test('copied metadata becomes invalid after any prose or identity replacement', () => {
  const row = ui();
  for (const changed of [
    {...row,text:'changed'}, {...row,parts:[{kind:'text',text:'changed'}]},
    {...row,parts:row.parts.map(p=>({...p}))}, {...row,parts:[]},
    {...row,id:'new'}, {...row,responseKey:'response:new'}, {...row,role:'user'},
  ]) assert.equal(raw(changed),null);
  const mutated = ui(); mutated.parts[0].text='in-place changed';
  assert.equal(raw(mutated),null);
  const replaced = sourced({...row,text:'new',parts:[{kind:'text',text:'new'}]},'new');
  assert.equal(raw(replaced),'new');
});

test('tool-only spreads and production tool merging keep valid source', () => {
  const row = ui(), extended = {...row,parts:[...row.parts,tool]};
  assert.equal(raw(extended),aggregate);
  const incoming = ui();
  assert.equal(raw(mergeToolParts(incoming,extended)),aggregate);
  const applied = applyToolResults([extended],[{callId:'t1',name:'bash',output:'done',isError:false,pruned:false}]).messages[0];
  assert.equal(raw(applied),aggregate);
  assert.equal(applied.parts.at(-1).state,'ok');
  // A sourceless full snapshot never inherits the previous revision's proof.
  assert.equal(raw(mergeToolParts(unsourced(incoming),extended)),null);
});

test('saveTail explicitly strips source metadata and preserves display text', async () => {
  const row=ui(), path='/synthetic-cache',namespace='provenance-save';
  await saveTail(path,[row],namespace);const record=idb.record(namespace,path);assert.ok(record);
  assert.equal(Object.getOwnPropertySymbols(record.messages[0]).length,0);
  assert.equal(record.messages[0].text,display);assert.deepEqual(record.messages[0].parts,row.parts);
  assert.equal(raw(row),aggregate);
  const cached=await loadTail(path,namespace);assert.ok(cached);assert.equal(raw(cached.messages[0]),null);
});

test('loadTail independently drops a valid injected in-memory proof without rewriting', async () => {
  const path='/synthetic-cache',namespace='provenance-load';await saveTail(path,[ui()],namespace);
  const before=idb.record(namespace,path),row=ui();idb.inject({...before,messages:[row]});
  assert.equal(raw(idb.record(namespace,path).messages[0]),aggregate);
  const writes=idb.calls.put;const cached=await loadTail(path,namespace);
  assert.ok(cached);assert.equal(raw(cached.messages[0]),null);assert.equal(Object.getOwnPropertySymbols(cached.messages[0]).length,0);
  assert.equal(cached.messages[0].text,display);assert.equal(idb.calls.put,writes);assert.equal(raw(row),aggregate);
});
