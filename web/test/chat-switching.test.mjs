// Three chats, opened one after another faster than they answer. Pages, bundles, saved copies and lost connections
// come in any order. Once the link is good, the chat opened last must show its own rows soon.
import assert from "node:assert/strict";
import test from "node:test";

import { FakeWebSocket, clock, drained, freshPhone, network, prng } from "./support/replay/browser.mjs";
import { SimDaemon } from "./support/replay/daemon.mjs";
import { PROVIDERS, SimOmp } from "./support/replay/omp.mjs";

/** How long a chat may take to open on a good link. */
const SOON_MS = 3_000;

async function openLast(seed) {
  const roll = prng(seed), upTo = (n) => 1 + Math.floor(roll() * n), pick = (list) => list[Math.floor(roll() * list.length)];
  const { app, token, path } = await freshPhone(seed);
  const chats = [0, 1, 2].map((n) => {
    const omp = new SimOmp(pick(PROVIDERS)), own = path.replace("replay-", `replay-${n}`);
    const daemon = new SimDaemon({ omp, path: own, owner: pick(["child", "bridge"]), cap: pick([6, 64, 64]) });
    for (let i = upTo(10); i > 0; i--) {
      if (roll() < 0.3) omp.haul(upTo(40), roll());
      else { omp.step(roll()); omp.finish(roll()); }
    }
    daemon.route();
    return { omp, daemon, path: own };
  });
  const chatOf = (own) => chats.find((chat) => chat.path === own) ?? chats[0];
  let requests = [], sockets = [];
  const decodes = [], errors = [], crash = (error) => errors.push(error);
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  network.dial = (socket) => {
    if (socket.url.pathname !== "/ws") return;
    const link = { socket, daemon: chatOf(socket.url.searchParams.get("session")).daemon };
    sockets.push(link);
    socket.sent = (data) => { const frame = JSON.parse(data); if (frame.type === "visibility") link.daemon.setVisible(socket, frame.visible); };
    socket.closed = () => { link.daemon.detach(socket); sockets = sockets.filter((other) => other !== link); };
  };
  network.request = (request) => requests.push(request);
  network.decode = (finish) => decodes.push(finish);
  /** Opens a socket, or brings its next frame. */
  const wire = async ({ socket, daemon }) => {
    if (socket.readyState === FakeWebSocket.CONNECTING) {
      daemon.attach(socket);
      socket.readyState = FakeWebSocket.OPEN;
      socket.onopen?.({});
    } else {
      const data = daemon.frame(socket);
      if (data === null) return false;
      socket.onmessage?.({ data });
    }
    await drained();
    return true;
  };
  const read = ({ url, init }) => {
    const own = url.searchParams.get("session") ?? (init.body ? JSON.parse(init.body).sessionPath : null);
    return JSON.stringify(chatOf(own).daemon.answer(url, init));
  };
  const answer = async (request, lost = false) => {
    requests = requests.filter((other) => other !== request);
    if (request.settled) return;
    request.settled = true;
    if (lost) request.reject(new TypeError("Failed to fetch"));
    else {
      const text = request.body ?? read(request), ok = text !== "null";
      request.resolve({
        ok, status: ok ? 200 : 404, body: null, headers: new Headers({ "content-type": "application/json" }),
        json: async () => ok ? JSON.parse(text) : { ok: false }, text: async () => text,
      });
    }
    await drained();
  };
  const decode = async (index) => { decodes.splice(index, 1)[0](); await drained(); };
  const show = (visibility) => { document.visibilityState = visibility; document.dispatchEvent({ type: "visibilitychange" }); };

  const store = app.createOmpStore(), controller = new app.OmpSessionController(store, token, "http://daemon.test");
  let chat;
  const open = () => {
    chat = pick(chats);
    if (roll() < 0.3) controller.closeSession();
    void controller.openSession(chat.path).catch(crash);
  };
  try {
    open();
    for (let i = 20 + upTo(60); i > 0; i--) {
      const what = roll();
      if (what < 0.2) open();
      else if (what < 0.4) { const link = pick(sockets); for (let n = upTo(4); link && n > 0; n--) await wire(link); }
      else if (what < 0.6) { if (requests.length) await answer(pick(requests), roll() < 0.05); }
      else if (what < 0.68) { if (decodes.length) await decode(Math.floor(roll() * decodes.length)); }
      // Read now, and on its way for a while yet.
      else if (what < 0.72) { const request = pick(requests); if (request) request.body ??= read(request); }
      else if (what < 0.84) { const other = pick(chats); other.omp.step(roll()); other.daemon.route(); if (roll() < 0.5) other.daemon.watch(); }
      else if (what < 0.87) {
        const link = pick(sockets);
        if (link) { link.socket.readyState = FakeWebSocket.CLOSED; link.socket.closed(); link.socket.onclose?.({}); }
      }
      else if (what < 0.89) show(document.visibilityState === "hidden" ? "visible" : "hidden");
      else await clock.advance(pick([5, 40, 190, 400, 1_600]));
      await drained();
    }
    if (document.visibilityState === "hidden") show("visible");
    if (roll() < 0.7) open();
    const opened = () => { const { isOpening, messages, streamingMessage } = store.getState(); return !isOpening && (messages.length > 0 || !!streamingMessage); };
    for (let waited = 0; waited <= SOON_MS && !opened(); waited += 100) {
      while (decodes.length) await decode(0);
      for (const link of [...sockets]) {
        link.daemon.route();
        link.daemon.watch();
        while (await wire(link)) while (decodes.length) await decode(0);
      }
      for (const request of [...requests]) await answer(request);
      await clock.advance(100);
    }
    assert.deepEqual(errors, []);
    const state = store.getState(), { lines } = chat.omp;
    // omp keeps the first message of a new chat to itself until it has a reply to write with it.
    const written = chat.omp.truth().some((row) => lines.some((line) => line.entry.id === row.uid));
    assert.ok(opened() || !written, `not open after ${SOON_MS} ms: ${state.transcript.lines.length} lines, opening ${state.isOpening}, ${state.connection}, ${state.error}`);
    for (const { id, at } of state.transcript.lines) {
      if (id && at !== undefined) assert.ok(lines.some((line) => line.entry.id === id && line.start === at), `${id} at ${at} is not from this chat`);
    }
  } finally {
    process.off("uncaughtException", crash);
    process.off("unhandledRejection", crash);
    controller.dispose();
    for (const request of requests) request.reject(new TypeError("Failed to fetch"));
    await drained();
    clock.reset();
  }
}

test("the chat opened last opens, however many were opened before it and in whatever order they answer", async () => {
  const from = Number(process.env.PULSE_REPLAY_FROM ?? 1), count = Number(process.env.PULSE_REPLAY_SEEDS ?? 150), broken = [];
  for (let seed = from; seed < from + count; seed++) await openLast(seed).catch((error) => broken.push(`seed ${seed}: ${error.message}`));
  assert.deepEqual(broken, []);
});
