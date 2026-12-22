import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const source = (path) => JSON.stringify(resolve(root, "web", path));
const code = await bundleDomFixture(`
  import {createOmpStore} from ${source("src/runtime/omp-store.ts")};
  import {createUserMessage} from ${source("src/domain/messages.ts")};
  import {withLocalSendOwner} from ${source("src/domain/local-send-provenance.ts")};
  import {projectPendingIntents} from ${source("src/runtime/browser-pending-presentation.ts")};
  import {tellChat} from ${source("test/support/transcript.mjs")};
  window.fixture = {createOmpStore, createUserMessage, withLocalSendOwner, projectPendingIntents, tellChat};
`);
const dom = createDomFixture(code);
test.after(() => dom.close());
const { createOmpStore, createUserMessage, withLocalSendOwner, projectPendingIntents, tellChat } = dom.window.fixture;

// A message sent while a reply is written is not what that reply answers. It
// used to stand above the running reply, or nowhere at all until the reply
// ended. omp has not taken it yet, so it belongs in the bar where omp's own
// queue will show it, and in the transcript under the reply once it is taken.
const PATH = "/synthetic/mid-stream", controller = {};
const row = (id, role, text, extra = {}) => ({ id, role, text, parts: [{ kind: "text", text }], ...extra });
const user = (id, text) => row(id, "user", text);
const assistant = (id, text, extra) => row(id, "assistant", text, extra);
const ids = (messages) => Array.from(messages, (message) => message.id);

function chat() {
  const store = createOmpStore(), outbox = [], told = tellChat(store);
  told.read([user("u0", "earlier"), assistant("a0", "answer")]);
  return {
    store, ...told,
    sent(commandId, text, { waits = true, state = "accepted" } = {}) {
      const entry = { commandId, sessionPath: PATH, text, imageCount: 0, state, createdAt: Date.now() + outbox.length };
      outbox.push(entry);
      told.send(withLocalSendOwner(createUserMessage(text, commandId, entry.createdAt), entry, "scope", controller, () => true), waits);
      return entry;
    },
    shown() {
      const { messages, queuedMessages, transcript: { waiting, asked, live } } = store.getState();
      const { messages: rows, pending } = projectPendingIntents(messages, outbox, PATH, "scope", controller,
        { queued: queuedMessages, waiting, busy: asked || live !== null, hasEarlier: false });
      return { rows: ids(rows), bar: Array.from(pending, (entry) => entry.commandId) };
    },
  };
}
const LIVE = { responseKey: "response:r1" };

test("a message sent while a reply is written waits in the bar, then stands under that reply", () => {
  const f = chat();
  f.sent("cmd-1", "write twenty sections", { waits: false });
  assert.deepEqual(f.shown(), { rows: ["u0", "a0", "local:cmd-1"], bar: [] }, "the turn's own prompt is on screen at once");
  f.take("write twenty sections");
  f.write(assistant("live:r1", "Here are", LIVE));

  f.sent("cmd-2", "one word: what is 5+5?");
  f.write(assistant("live:r1", "Here are twenty sections", LIVE));
  assert.deepEqual(f.shown(), { rows: ["u0", "a0", "local:cmd-1"], bar: ["cmd-2"] });

  f.finish();
  assert.deepEqual(f.shown(), { rows: ["u0", "a0", "local:cmd-1", "live:r1"], bar: ["cmd-2"] }, "between replies omp has still not taken it");
  f.take("one word: what is 5+5?");
  f.write(assistant("live:r2", "10", { responseKey: "response:r2" }));
  f.finish();
  assert.deepEqual(f.shown(), { rows: ["u0", "a0", "local:cmd-1", "live:r1", "local:cmd-2", "live:r2"], bar: [] });

  f.save([user("e1", "write twenty sections"), assistant("e2", "Here are twenty sections", LIVE), user("e3", "one word: what is 5+5?"), assistant("e4", "10", { responseKey: "response:r2" })]);
  assert.deepEqual(f.shown(), { rows: ["u0", "a0", "e1", "e2", "e3", "e4"], bar: [] }, "the file's order is the one that was shown");
});

test("a send that failed during a reply keeps its row in the bar, where its Retry is", () => {
  const f = chat();
  f.write(assistant("live:r1", "Here are", LIVE));
  f.sent("cmd-2", "this one failed", { state: "failed" });
  assert.deepEqual(f.shown().bar, ["cmd-2"]);
});

test("a message sent twice because the first never arrived is known by the one the computer has", () => {
  const f = chat();
  f.sent("lost", "continue", { state: "uncertain" });
  f.sent("second", "continue", { state: "running" });
  f.store.getState().apply({ type: "taken", text: "continue", unconfirmed: new Set(["local:lost"]) });
  assert.deepEqual(f.shown(), { rows: ["u0", "a0", "local:second"], bar: ["lost"] });
});
