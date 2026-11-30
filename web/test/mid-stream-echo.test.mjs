import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const code = await bundleDomFixture(`
  import {createOmpStore} from ${JSON.stringify(resolve(root, "web/src/runtime/omp-store.ts"))};
  import {hideMidStreamEchoes, localEchoIds, midStreamEchoIndex} from ${JSON.stringify(resolve(root, "web/src/runtime/held-echo-presentation.ts"))};
  window.fixture = {createOmpStore, hideMidStreamEchoes, localEchoIds, midStreamEchoIndex};
`);
const dom = createDomFixture(code);
test.after(() => dom.close());
const { createOmpStore, hideMidStreamEchoes, localEchoIds, midStreamEchoIndex } = dom.window.fixture;

// A follow-up sent while a reply streams. omp writes it after that reply, so a
// reload shows prompt, reply, follow-up; the phone's echo of it is appended long
// before the reply commits and used to end up above it, until the chat was reopened.
const user = (id, text) => ({ id, role: "user", text, parts: [{ kind: "text", text }] });
const assistant = (id, text, extra = {}) => ({ id, role: "assistant", text, parts: [{ kind: "text", text }], ...extra });
const ids = (messages) => Array.from(messages, (message) => message.id);

function started() {
  const store = createOmpStore();
  const s = store.getState();
  s.setHistory([user("u0", "earlier"), assistant("a0", "answer")]);
  // This turn's own prompt: its echo is on screen before the reply starts.
  s.appendMessage(user("local:cmd-1", "write twenty sections"));
  s.setStreamingMessage(assistant("live:r1", "Here are", { responseKey: "r1" }));
  return store;
}

test("the reply that was streaming when a follow-up was sent commits before it", () => {
  const store = started();
  store.getState().appendMessage(user("local:cmd-2", "one word: what is 5+5?"));
  store.getState().setStreamingMessage(assistant("live:r1", "Here are twenty sections", { responseKey: "r1" }));
  store.getState().commitStreamingMessage();
  assert.deepEqual(ids(store.getState().messages), ["u0", "a0", "local:cmd-1", "live:r1", "local:cmd-2"]);
  assert.equal(store.getState().streamEchoBaseline, null, "nothing is streaming any more");
});

test("without a follow-up the reply still commits at the end, after its own prompt's echo", () => {
  const store = started();
  store.getState().commitStreamingMessage();
  assert.deepEqual(ids(store.getState().messages), ["u0", "a0", "local:cmd-1", "live:r1"]);
});

test("an echo that was already on screen when the reply began is not a follow-up", () => {
  const messages = [user("u0", "a"), user("local:early", "queued before"), assistant("a0", "reply")];
  const baseline = localEchoIds(messages);
  assert.equal(midStreamEchoIndex(messages, baseline), -1);
  assert.equal(midStreamEchoIndex(messages, null), -1, "no stream, no baseline");
  const withLate = [...messages, user("local:late", "sent mid-reply")];
  assert.equal(midStreamEchoIndex(withLate, baseline), 3);
});

test("while the reply streams the follow-up's echo is held back, and it returns once the reply is committed", () => {
  const store = started();
  store.getState().appendMessage(user("local:cmd-2", "one word: what is 5+5?"));
  const { messages, streamEchoBaseline } = store.getState();
  assert.deepEqual(ids(hideMidStreamEchoes(messages, streamEchoBaseline, [])), ["u0", "a0", "local:cmd-1"]);
  store.getState().commitStreamingMessage();
  const after = store.getState();
  assert.deepEqual(ids(hideMidStreamEchoes(after.messages, after.streamEchoBaseline, [])), ids(after.messages));
});

test("a follow-up whose send failed stays visible while the reply streams: its Retry is on the echo", () => {
  const store = started();
  store.getState().appendMessage(user("local:cmd-2", "this one failed"));
  const { messages, streamEchoBaseline } = store.getState();
  const failed = [{ commandId: "cmd-2", state: "failed" }];
  assert.ok(ids(hideMidStreamEchoes(messages, streamEchoBaseline, failed)).includes("local:cmd-2"));
});

test("a new stream measures against the echoes it has behind it, so the follow-up's own reply stays after it", () => {
  const store = started();
  store.getState().appendMessage(user("local:cmd-2", "one word: what is 5+5?"));
  store.getState().commitStreamingMessage();
  store.getState().setStreamingMessage(assistant("live:r2", "10", { responseKey: "r2" }));
  store.getState().commitStreamingMessage();
  assert.deepEqual(ids(store.getState().messages), ["u0", "a0", "local:cmd-1", "live:r1", "local:cmd-2", "live:r2"]);
});
