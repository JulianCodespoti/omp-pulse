import test, { after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "../node_modules/rolldown/dist/index.mjs";

// Exercise the production store, normalizer, and cache. No source copies,
// browser, daemon, persistent database, sockets, or provider calls are used.
const root = fileURLToPath(new URL("../../", import.meta.url));
const source = `
  export { tellChat } from ${JSON.stringify(resolve(root, "web/test/support/transcript.mjs"))};
  export { createOmpStore } from ${JSON.stringify(resolve(root, "web/src/runtime/omp-store.ts"))};
  export { entryToUiMessage, entriesToTranscript } from ${JSON.stringify(resolve(root, "web/src/domain/messages.ts"))};
  export { saveTail, loadTail } from ${JSON.stringify(resolve(root, "web/src/runtime/offline-cache.ts"))};
`;
const build = await rolldown({
  input: "live-markdown-policy-fixture",
  platform: "node",
  plugins: [{
    name: "live-markdown-policy-fixture",
    resolveId: (id) => id === "live-markdown-policy-fixture" ? "\0live-markdown-policy-fixture" : null,
    load: (id) => id === "\0live-markdown-policy-fixture" ? source : null,
  }],
});
let actual;
try {
  const generated = await build.generate({ format: "esm", codeSplitting: false });
  assert.equal(generated.output.length, 1, "fixture must bundle all production dependencies");
  actual = await import(`data:text/javascript;base64,${Buffer.from(generated.output[0].code).toString("base64")}`);
} finally {
  await build.close();
}
const { createOmpStore, tellChat, entryToUiMessage, entriesToTranscript, saveTail, loadTail } = actual;
const path = "/synthetic/live-markdown.jsonl";
const prose = "## First section\n\nA complete reply.\n\n## Last section\n\nExact source.\n";
const message = (id = "assistant-stable", extra = {}) => ({
  id, role: "assistant", text: prose, parts: [{ kind: "text", text: prose }], ...extra,
});
const fixture = () => {
  const store = createOmpStore();
  store.getState().beginSession(path);
  return store;
};
const noHint = (row, detail = "cold history must not own the live hint") => {
  assert.ok(row, "expected a message");
  assert.equal(Object.hasOwn(row, "eagerMarkdown"), false, detail);
};
const eager = (row, detail = "the currently owned live response must remain eager") => {
  assert.ok(row, "expected a message");
  assert.equal(row.eagerMarkdown, true, detail);
};
// Minimal asynchronous IndexedDB adapter for the real saveTail/loadTail code.
// It clones at both boundaries and implements request/cursor completion, so a
// swallowed write failure cannot pass merely because loadTail returned null.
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
              return request(() => structuredClone(table.records.get(key)));
            },
            put(value) {
              calls.put++;
              const copied = structuredClone(value);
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
                    key: pair[0], value: structuredClone(pair[1]),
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
    record: (namespace, sessionPath) => structuredClone(stores.get("history")?.records.get(`${namespace}:${sessionPath}`)),
    inject(record) { stores.get("history").records.set(record.key, structuredClone(record)); },
  };
}
const idb = memoryIndexedDb();
const previousIndexedDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: idb.indexedDB });
after(() => {
  if (previousIndexedDb) Object.defineProperty(globalThis, "indexedDB", previousIndexedDb);
  else delete globalThis.indexedDB;
});

test("a reply read as it was written stays drawn in full when its saved line takes over, and when that line is read again", () => {
  const store = fixture(), told = tellChat(store), reply = message("live", { responseKey: "response:r1" });
  told.write(reply);
  noHint(reply, "the reply that was handed in is left as it was");
  eager(store.getState().streamingMessage);
  told.finish();
  eager(store.getState().messages[0]);
  const saved = message("saved", { responseKey: "response:r1" });
  told.save([saved]);
  eager(store.getState().messages[0]);
  noHint(saved, "the saved line that was handed in is left as it was");
  told.save([{ ...saved, text: "Revised.", parts: [{ kind: "text", text: "Revised." }] }]);
  eager(store.getState().messages[0]);
  assert.equal(store.getState().messages[0].text, "Revised.", "only how it is drawn is kept, never what it said");
});

for (const page of ["read", "save", "older"]) {
  test(`rows nobody watched being written are drawn from the top down (${page})`, () => {
    const store = fixture(), told = tellChat(store);
    told.write(message("live", { responseKey: "response:r1" }));
    told.finish();
    told[page]([message("question", { role: "user" }), message("other", { responseKey: "response:other" })]);
    for (const row of store.getState().messages) if (row.sourceEntryId) noHint(row);
  });
}

test("a reply that left the window, or was read on another visit, comes back drawn from the top down", () => {
  const store = fixture(), told = tellChat(store), saved = [message("e1", { responseKey: "response:r1" }), message("e2", { responseKey: "response:r2" })];
  for (const reply of saved) {
    told.write({ ...reply, id: "live" });
    told.finish();
    told.save([reply]);
  }
  for (const row of store.getState().messages) eager(row);
  store.getState().apply({ type: "window", max: 1, keep: "newest" });
  told.older([saved[0]]);
  assert.deepEqual(store.getState().messages.map((row) => row.eagerMarkdown), [undefined, true]);
  store.getState().beginSession("/synthetic/other.jsonl");
  store.getState().beginSession(path);
  told.read(saved);
  for (const row of store.getState().messages) noHint(row);
});

test("nothing on the wire can say how a reply is drawn", () => {
  const entry = { type: "message", id: "e1", eagerMarkdown: true,
    message: { role: "assistant", timestamp: 1700000000000, api: "synthetic", provider: "synthetic", model: "synthetic", content: prose, eagerMarkdown: true } };
  noHint(entryToUiMessage(entry, 0));
});

test("offline saveTail serializes no eager hints and loadTail cannot revive live ownership", async () => {
  const namespace = "synthetic-policy-roundtrip";
  const rows = Array.from({ length: 55 }, (_, index) => message(`cache-${index}`, {
    responseKey: `response:cache-${index}`, eagerMarkdown: true, createdAt: new Date(1000 + index), completedAt: new Date(2000 + index),
  }));
  await saveTail(path, rows, namespace);
  const stored = idb.record(namespace, path);
  assert.ok(stored, "saveTail must really write through IndexedDB");
  assert.equal(stored.messages.length, 55);
  assert.equal(JSON.stringify(stored).includes('"eagerMarkdown"'), false, "serialized storage must exclude the client-only field");
  for (const row of stored.messages) noHint(row);
  for (const row of rows) eager(row, "offline serialization must not strip the currently owned input");
  const cached = await loadTail(path, namespace);
  assert.ok(cached, "loadTail must read the saved record");
  assert.equal(cached.savedAt, stored.savedAt);
  assert.equal(cached.messages.length, 55);
  for (const row of cached.messages) {
    noHint(row);
    assert.equal(row.text, prose);
    assert.deepEqual(row.parts, [{ kind: "text", text: prose }]);
    assert.ok(row.createdAt instanceof Date);
    assert.ok(row.completedAt instanceof Date);
  }
  const reopened = fixture();
  tellChat(reopened).read(cached.messages);
  for (const row of reopened.getState().messages) noHint(row);
  assert.equal(idb.calls.open, 1);
  assert.ok(idb.calls.put > 0 && idb.calls.cursor > 0 && idb.calls.get > 0, "exercise write, pruning scan, and read boundaries");
});

test("loadTail strips a stored injected hint independently of saveTail sanitization", async () => {
  const namespace = "synthetic-policy-injected";
  // Open through the public API, then represent data left by an older or
  // compromised cache writer. The load must be safe without calling saveTail.
  await saveTail(path, [message("bootstrap")], namespace);
  const base = idb.record(namespace, path);
  const rows = [
    message("injected-created", { responseKey: "response:injected", eagerMarkdown: true, createdAt: "2026-10-07T00:00:00.000Z" }),
    message("injected-completed", { eagerMarkdown: true, completedAt: "2026-10-07T00:01:00.000Z" }),
    message("injected-undated", { eagerMarkdown: false }),
  ];
  idb.inject({ ...base, messages: rows });
  assert.equal(idb.record(namespace, path).messages[0].eagerMarkdown, true);
  const writesBefore = idb.calls.put;
  const cached = await loadTail(path, namespace);
  assert.ok(cached);
  assert.equal(cached.messages.length, 3);
  assert.equal(idb.calls.put, writesBefore, "revival cannot depend on a sanitizing rewrite");
  for (const row of cached.messages) noHint(row);
  assert.ok(cached.messages[0].createdAt instanceof Date);
  assert.ok(cached.messages[1].completedAt instanceof Date);
  assert.equal(cached.messages[0].responseKey, "response:injected");
  assert.equal(cached.messages[0].text, prose);
  assert.equal(idb.record(namespace, path).messages[0].eagerMarkdown, true, "read must operate on a cloned record");
});


test("optimistic attachment composition is neither persisted nor revived", async () => {
  const namespace = "synthetic-local-attachment-count";
  const row = message("local:photo-command", {role: "user", text: "Caption", parts: [{kind: "text", text: "Caption"}], localAttachmentCount: 2});
  const store = fixture();
  tellChat(store).send(row);
  await saveTail(path, store.getState().messages, namespace);
  const stored = idb.record(namespace, path);
  assert.ok(stored);
  assert.equal(Object.hasOwn(stored.messages[0], "localAttachmentCount"), false);
  assert.equal(row.localAttachmentCount, 2, "serialization does not mutate the active message");
  const loaded = await loadTail(path, namespace);
  assert.equal(Object.hasOwn(loaded.messages[0], "localAttachmentCount"), false);
  idb.inject({...stored, messages: [row]});
  const writes = idb.calls.put;
  const revived = await loadTail(path, namespace);
  assert.equal(Object.hasOwn(revived.messages[0], "localAttachmentCount"), false);
  assert.equal(revived.messages[0].text, "Caption");
  assert.equal(idb.calls.put, writes, "revival needs no cache rewrite");
});

test("native search coverage and provider failure survive the actual cold-open cache", async () => {
  const namespace = "synthetic-native-search-cache";
  const coverage = {matchCount:24,fileCount:1,truncated:true,perFileLimitReached:24,fileLimitReached:20,linesTruncated:true,
    meta:{truncation:{direction:"head",truncatedBy:"bytes",totalLines:999,totalBytes:99999,outputLines:24,outputBytes:1024}}};
  const providerError = "All web search providers failed: Brave: denied";
  const entries = ["grep", "web_search"].flatMap((name, index) => [
    {type:"message",id:`search-call-${index}`,message:{role:"assistant",content:[{type:"toolCall",id:`search-${index}`,name,arguments:{query:"needle"}}]}},
    {type:"message",id:`search-result-${index}`,message:{role:"toolResult",toolName:name,toolCallId:`search-${index}`,
      content:[{type:"text",text:index ? `Error: ${providerError}` : "recorded match\n".repeat(2000)}],
      details:index ? {response:{provider:"brave",sources:[]},error:providerError} : coverage}},
  ]);
  const rows = entriesToTranscript(entries).messages;
  await saveTail(path, rows, namespace);
  const cached = await loadTail(path, namespace);
  assert.ok(cached);
  const [grep, web] = cached.messages.map(message => message.parts[0]);
  assert.deepEqual(grep.search, rows[0].parts[0].search);
  assert.equal(grep.search.perFileLimitReached, 24);
  assert.equal(grep.search.fileLimitReached, 20);
  assert.equal(grep.search.linesTruncated, true);
  assert.equal(grep.search.outputTruncated, true);
  assert.ok(grep.output.length < rows[0].parts[0].output.length, "the real cache cap runs without discarding coverage");
  assert.equal(web.state, "error");
  assert.equal(web.search.error, providerError);
  assert.equal(web.output, `Error: ${providerError}`);
});
