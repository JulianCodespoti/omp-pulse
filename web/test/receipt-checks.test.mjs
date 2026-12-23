// How often the phone asks the computer about the messages it sent, and whether it still learns how each one went.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeWebSocket, clock, drained, freshPhone, network } from "./support/replay/browser.mjs";

/** Time passes, and what the phone began in it is done: reading and writing its own store takes turns of the event loop. */
async function pass(ms) {
  await clock.advance(ms);
  for (let i = 0; i < 40; i++) await drained();
}

/** A phone with a chat open, and a computer that answers from `standing`: the state of each message it has. */
async function openChat(t, seed) {
  const { app, token, path } = await freshPhone(seed);
  const standing = new Map(), asked = [], sockets = [], unanswered = [];
  // The sender takes one message at a time, for every chat of the process: the next test's would wait for this one's.
  t.after(async () => {
    for (const request of unanswered) request.reject(new TypeError("Failed to fetch"));
    await pass(0);
  });
  const chat = {
    standing, asked,
    /** The computer has the message, and its answer to the send is lost. */
    losesAnswers: false,
    /** A message this computer never got. */
    isOutOfReach: false,
    connect() {
      const socket = sockets.at(-1);
      socket.readyState = FakeWebSocket.OPEN;
      socket.onopen?.({});
      chat.hear({ type: "bundle", history: { entries: [], endOffset: 0, nextBefore: null }, running: false, sessionState: authority("idle") });
    },
    disconnect() {
      const socket = sockets.at(-1);
      socket.readyState = FakeWebSocket.CLOSED;
      socket.onclose?.({});
    },
    dials: () => sockets.length,
    hear: (frame) => sockets.at(-1).onmessage?.({ data: JSON.stringify(frame) }),
    /** omp works on the message for `ms`. `late`: how long after the end the computer writes down how it went. */
    async turn(ms, late = 0) {
      const [id] = standing.keys();
      standing.set(id, "running");
      say({ type: "agent_start" });
      say({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "Fix the login" }], timestamp: clock.now } });
      await pass(ms);
      if (late === 0) standing.set(id, "completed");
      say({ type: "agent_end" }, "idle");
      say({ type: "prompt_result", status: "completed" }, "idle");
      await pass(late);
      standing.set(id, "completed");
    },
    message: () => controller.getSavedPrompts()[0]?.state,
  };
  let revision = 0;
  const authority = (turn) => ({
    daemonInstanceId: "d", revision: ++revision, bindingEpoch: 1, owner: { kind: "child", pid: 7 }, turn, confidence: "confirmed",
    connection: "connected", observedAt: clock.now, activity: null,
    capabilities: { read: true, stream: true, control: true, send: true, stop: true, queue: true, interrupt: true },
  });
  const say = (event, turn = "running") => chat.hear({ type: "event", event, sessionState: authority(turn) });
  const answers = (url, init) => {
    if (url.pathname === "/api/version") return { protocolVersion: 1, minClientProtocolVersion: 1, releaseId: "replay", capabilities: ["receipt-session-binding-v1"] };
    if (url.pathname === "/api/prompt") {
      const { commandId } = JSON.parse(init.body);
      if (!chat.isOutOfReach) standing.set(commandId, "received");
      return chat.losesAnswers || chat.isOutOfReach ? undefined : receipt(commandId);
    }
    if (url.pathname.startsWith("/api/receipts/")) {
      asked.push(clock.now);
      return receipt(url.pathname.slice("/api/receipts/".length));
    }
    return {};
  };
  const receipt = (commandId) => standing.has(commandId) ? {
    ok: true, receipt: { commandId, sessionPath: path, state: standing.get(commandId), createdAt: clock.now, updatedAt: clock.now },
    receiptBinding: { version: 1, requestedSessionPath: path, canonicalSessionPath: path },
  } : null;
  network.dial = (socket) => { if (socket.url.pathname === "/ws") sockets.push(socket); };
  network.request = (request) => {
    const body = answers(request.url, request.init);
    if (body === undefined) return void unanswered.push(request);
    request.settled = true;
    request.resolve({
      status: body ? 200 : 404, ok: body !== null, headers: new Headers({ "content-type": "application/json" }),
      json: async () => body ?? { ok: false, error: "receipt not found" }, text: async () => JSON.stringify(body), body: null,
    });
  };
  const controller = new app.OmpSessionController(app.createOmpStore(), token, "http://daemon.test");
  void controller.openSession(path);
  chat.connect();
  await pass(20);
  chat.send = async () => {
    void controller.sendPrompt("Fix the login").catch(() => {});
    await pass(100);
  };
  return chat;
}

test("a turn of a minute costs a handful of questions, and its message is settled as it ends", async (t) => {
  const chat = await openChat(t, 1);
  await chat.send();
  assert.equal(chat.message(), "received");
  await chat.turn(60_000);
  await pass(50);
  assert.equal(chat.message(), "completed");
  assert.ok(chat.asked.length <= 5, `asked ${chat.asked.length} times`);
  chat.asked.length = 0;
  await pass(120_000);
  assert.equal(chat.asked.length, 0, "nothing is left to ask about");
});

test("an outcome the computer writes down after it told of the end is still heard", async (t) => {
  const chat = await openChat(t, 2);
  await chat.send();
  await chat.turn(5_000, 800);
  await pass(1_500);
  assert.equal(chat.message(), "completed");
});

test("a turn that ended while the connection was down settles its message on the way back", async (t) => {
  const chat = await openChat(t, 3);
  await chat.send();
  const [id] = chat.standing.keys();
  chat.standing.set(id, "running");
  chat.disconnect();
  await pass(40_000);
  chat.standing.set(id, "completed");
  assert.ok(chat.dials() > 1, "the phone dials again by itself");
  chat.connect();
  await pass(100);
  assert.equal(chat.message(), "completed");
});

test("a message whose answer was lost is asked for within seconds", async (t) => {
  const chat = await openChat(t, 4);
  chat.losesAnswers = true;
  await chat.send();
  assert.equal(chat.message(), "dispatching");
  await pass(2_000);
  assert.equal(chat.message(), "received");
});

test("a message the computer never got is asked for often at first, and seldom after a while", async (t) => {
  const chat = await openChat(t, 5);
  chat.isOutOfReach = true;
  await chat.send();
  await pass(10_000);
  assert.ok(chat.asked.length >= 8, `asked ${chat.asked.length} times in the first ten seconds`);
  await pass(180_000);
  assert.equal(chat.message(), "uncertain");
  chat.asked.length = 0;
  await pass(120_000);
  assert.ok(chat.asked.length <= 5, `asked ${chat.asked.length} times in two minutes`);
});
