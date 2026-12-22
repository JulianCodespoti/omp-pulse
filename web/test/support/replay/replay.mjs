// Replays one conversation through the shipped controller and store under a
// schedule of delays, losses and interruptions, and checks what the reader
// would see after every step.
//
// A schedule is a list of small operations and nothing else: the seed only
// writes the list. That is what makes a failure shrink. Any operation can be
// taken out and the rest still means something, because each one acts on
// whatever is there.
//
// Known open cases, by what the reader sees (`away`: the second argument of
// `schedule` is true):
//
// - 830655, 851402, away 840810, away 860142: after a gap in the connection a
//   message he sent stands below replies that came after it, until the chat
//   has caught up. It starts to do that at once.
// - away 860405: a slash command waiting in a chat that is open at the
//   computer is not shown while the chat catches up on a lot and the reader is
//   further up.
// - 861422: he removes a slash command from the queue just after sending
//   another. omp removes the right one, but the other leaves the screen, until
//   the turn ends: `commandBehind` counts one omp's queue has not told of yet.
// - 834424, 834671: an agent crashed before it had said a word, and somebody
//   then ran a shell command at the computer. An empty "Thinking" row stays
//   under that command until the next message or reply.
//
// And two that no schedule here can bring about, known from the code alone:
//
// - The computer's clock is set back. For as long as it was set back by, a new
//   reply shows only once it is finished, not while it is written.
// - With data saver on, a phone that fell behind can lack the beginning of the
//   reply being written until the model writes on: `take_owed_live`
//   (src/server/ws.rs) is asked only after a frame was sent.
import { FakeWebSocket, clock, drained, freshPhone, network, prng } from "./browser.mjs";
import { SimDaemon } from "./daemon.mjs";
import { PROVIDERS, SimOmp, chip } from "./omp.mjs";
import { Phone } from "./phone.mjs";

/** The page broke a promise to the reader. `code` groups failures; the text says which rows. */
class Broken extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

/** A row in a report: `~` marks a live copy, `'` one sent from this phone, `?` one omp never made. */
const label = ({ row, message }) => `${row ? row.uid : `?${message.id}`}${message.id.startsWith("live:") ? "~" : message.id.startsWith("local:") ? "'" : ""}`;
const list = (rows) => rows.slice(-14).map(label).join(" ");

class Replay {
  constructor({ app, path, age, phone, omp, daemon, owner, log, found }) {
    Object.assign(this, { app, path, age, phone, omp, daemon, owner, log, found });
    this.requests = [];
    this.decodes = [];
    this.sockets = [];
    this.errors = [];
    this.before = null;
    this.sends = 0;
    clock.setInterval(() => daemon.heartbeat(), 20_000);
    network.dial = (socket) => this.#dial(socket);
    network.request = (request) => this.requests.push(request);
    network.decode = (finish) => this.decodes.push(finish);
  }

  /** Stop at the first broken promise or, on a survey, note each kind once and go on. */
  #fail(code, detail) {
    if (!this.found) throw new Broken(code, detail);
    if (!this.found.has(code)) this.found.set(code, detail);
  }

  // ---- the network ---------------------------------------------------------------

  #dial(socket) {
    // The listing socket is not part of the conversation.
    if (socket.url.pathname !== "/ws") return;
    const link = { socket, muted: false };
    this.sockets.push(link);
    socket.sent = (data) => {
      const frame = JSON.parse(data);
      if (frame.type === "visibility" && !link.muted) this.daemon.setVisible(socket, frame.visible);
    };
    socket.closed = () => {
      this.daemon.detach(socket);
      this.sockets = this.sockets.filter((other) => other !== link);
    };
  }
  get #link() {
    return this.sockets.at(-1);
  }
  /** One step of the open socket: the handshake, then one frame per task. */
  async #wire() {
    const link = this.#link;
    if (!link || link.muted) return false;
    const { socket } = link;
    if (socket.readyState === FakeWebSocket.CONNECTING) {
      this.daemon.attach(socket);
      socket.readyState = FakeWebSocket.OPEN;
      socket.onopen?.({});
      await drained();
      return true;
    }
    const data = this.daemon.frame(socket);
    if (data === null) return false;
    this.log?.("frame", typeof data === "string" ? data : new TextDecoder().decode(data));
    socket.onmessage?.({ data });
    await drained();
    return true;
  }
  async #decode() {
    const waiting = this.decodes.splice(0);
    for (const finish of waiting) {
      finish();
      await drained();
    }
    return waiting.length > 0;
  }
  /** Read the answer now and hold it, or hand it over. The daemon's word is only as new as the read. */
  async #answer(request, deliver) {
    if (!request.settled) {
      // Null: the daemon has no such thing.
      request.body ??= JSON.stringify(this.daemon.answer(request.url, request.init));
      if (!deliver) return;
    }
    this.requests = this.requests.filter((other) => other !== request);
    if (request.settled) return;
    request.settled = true;
    const { body } = request;
    this.log?.(`${request.url.pathname}${request.url.search.replace(/session=[^&]*&?/, "")}`, body);
    const ok = body !== "null";
    request.resolve({
      status: ok ? 200 : 404, ok, headers: new Headers({ "content-type": "application/json" }),
      json: async () => ok ? JSON.parse(body) : { ok: false, error: "not found" }, text: async () => body, body: null,
    });
    await drained();
  }
  async #refuse(request) {
    this.requests = this.requests.filter((other) => other !== request);
    if (request.settled) return;
    request.settled = true;
    request.reject(new TypeError("Failed to fetch"));
    await drained();
  }

  // ---- operations ------------------------------------------------------------------

  async apply([kind, a = 0, b = 0]) {
    const { phone, omp, daemon } = this;
    switch (kind) {
      case "past":
        if (b > 0) omp.haul(b, a);
        else {
          omp.step(a);
          omp.finish(a);
        }
        daemon.route();
        break;
      case "omp": omp.step(a); break;
      case "finish": omp.finish(a); break;
      case "route": daemon.route(a); break;
      case "watch": daemon.watch(); break;
      case "wire": for (let n = 0; n < a && await this.#wire(); n++) this.check(kind); break;
      case "decode": await this.#decode(); break;
      case "http": {
        const request = this.requests[Math.floor(a * this.requests.length)];
        if (request) await (b === 2 ? this.#refuse(request) : this.#answer(request, b === 1));
        break;
      }
      case "flow": await this.#flow(); break;
      case "wait": await clock.advance(a); break;
      case "open": if (!phone.open) phone.enter(); break;
      case "leave": if (phone.open) phone.leave(); break;
      case "kill": phone.kill(); break;
      // The app starts anew with nothing in memory, as another release when `a` says so.
      case "boot":
        phone.kill();
        this.#visibility("hidden");
        await clock.advance(61_000);
        this.#visibility("visible");
        if (a > 0) this.age();
        break;
      case "hide": this.#visibility("hidden"); break;
      case "show": this.#visibility("visible"); break;
      case "sleep": if (document.visibilityState === "hidden") clock.freeze(a); break;
      case "drop": {
        const link = this.#link;
        if (!link) break;
        link.socket.readyState = FakeWebSocket.CLOSED;
        link.socket.closed();
        link.socket.onclose?.({});
        break;
      }
      case "mute": if (this.#link) this.#link.muted = true; break;
      case "net": window.dispatchEvent({ type: "omp-network-changed" }); break;
      case "lag": daemon.lag(); break;
      case "repeat": daemon.repeat(); break;
      case "send": {
        if (!phone.open || !phone.store.getState().sessionPath) break;
        // Typing takes a moment. It also keeps a send apart from an older message with the same words,
        // which the phone tells from it by time, to within a second.
        await clock.advance(1_100);
        const running = phone.store.getState().agentWorking;
        const text = a < 0.4 ? "continue" : `phone ${this.sends += 1}`;
        void phone.send(text, running ? (b < 0.5 ? "steer" : "queue") : undefined).catch((error) => this.errors.push(error));
        break;
      }
      case "command": {
        if (!phone.open || !phone.store.getState().sessionPath) break;
        await clock.advance(1_100);
        const name = a < 0.4 ? "/review" : a < 0.8 ? "/skill:check" : "/note";
        void phone.send(`${name} ${this.sends += 1}`, phone.store.getState().agentWorking ? (b < 0.5 ? "steer" : "queue") : undefined).catch((error) => this.errors.push(error));
        break;
      }
      case "take-back": void phone.takeBack(a, b > 0).catch(() => undefined); break;
      case "crash": daemon.crash(); break;
      case "restart": {
        const links = [...this.sockets];
        daemon.restart();
        for (const { socket } of links) {
          socket.readyState = FakeWebSocket.CLOSED;
          socket.closed();
          socket.onclose?.({});
        }
        break;
      }
      case "stop": if (phone.open) void phone.controller.abortTurn().catch(() => undefined); break;
      case "scroll": this.#scroll(a); break;
      case "latest": phone.latest(); break;
      case "move": omp.move(a, b > 0); break;
      case "compact": omp.compact(); break;
      case "prune": omp.prune(); break;
      // Only an omp the daemon started is followed to its copy.
      case "copy": if (this.owner === "child") daemon.copy(); break;
      // The other one of a chat and its copy.
      case "other":
        if (!omp.original) break;
        if (phone.open) phone.leave();
        phone.enter(phone.path === daemon.path ? this.path : daemon.path);
        break;
      default: throw new Error(`unknown operation ${kind}`);
    }
    await drained();
    await clock.advance(5);
    phone.observe();
    await drained();
    this.check(kind);
  }
  #visibility(next) {
    if (document.visibilityState === next) return;
    document.visibilityState = next;
    document.dispatchEvent({ type: "visibilitychange" });
    if (next === "visible") window.dispatchEvent({ type: "focus" });
  }
  /** One moment of a good connection: everything on its way arrives. */
  async #flow() {
    this.daemon.route();
    this.daemon.watch();
    let busy = await this.#decode();
    while (await this.#wire()) {
      busy = true;
      await this.#decode();
      this.check("flow");
    }
    for (const request of [...this.requests]) {
      await this.#answer(request, true);
      busy = true;
      this.check("flow");
    }
    this.phone.observe();
    await drained();
    return busy || this.requests.length > 0;
  }
  /** What leaves the screen by the reader's own hand is not missed. */
  #scroll(px) {
    this.phone.scroll(px);
    if (this.before && this.phone.open) this.before.visible = this.phone.arrived;
  }
  /** Leave it alone, on a good connection and on the screen, until nothing moves. */
  async settle(quiet = 4000) {
    this.#visibility("visible");
    this.omp.flush();
    let still = 0;
    for (let waited = 0; still < quiet && waited < 200_000; waited += 200) {
      // A message omp has in hand starts its turn at once: only the steps of a schedule can hold it up there.
      if (!this.omp.running && !this.omp.idle) this.omp.step(0.5);
      this.phone.retry();
      const busy = await this.#flow();
      await clock.advance(200);
      const open = !this.phone.open || this.phone.store.getState().connection === "open" && !this.#link?.muted;
      still = busy || !open ? 0 : still + 200;
      this.check("settle");
    }
  }
  /** Let the turn end: step by step on a link that keeps up, or in one burst on one that does not. */
  async conclude(steady) {
    if (steady) {
      const roll = prng(42);
      for (let guard = 0; !this.omp.idle && guard < 400; guard++) {
        this.omp.step(roll());
        await this.#flow();
      }
    } else this.omp.finish(0.42);
  }

  // ---- what must hold after every step -------------------------------------------------

  check(during) {
    const { phone } = this;
    for (const error of this.errors.splice(0)) this.#fail("error", String(error?.stack ?? error));
    phone.follow();
    if (!phone.open) {
      this.before = null;
      return;
    }
    const rows = phone.rows(), state = phone.store.getState();
    const seen = new Map(), slots = new Set(), calls = new Set();
    // omp puts no name on a message it takes. One sent from here that reads like another can be mistaken for
    // it while frames are missing, and is only told apart once the file has been read.
    const isClear = ({ message, row }) => during === "rest" || !message.id.startsWith("local:") || !phone.hasTwin(row);
    let last = null;
    for (const shown of rows) {
      const { message, row } = shown;
      if (!row) {
        if (message.text || message.parts.length > 0) this.#fail(`stray-${message.id.split(":")[0]}`, `${label(shown)} is no row omp made, in ${list(rows)}`);
        continue;
      }
      if (seen.has(row.uid) && isClear(shown)) this.#fail("twice", `${row.uid} is shown twice in ${list(rows)}`);
      seen.set(row.uid, message);
      const slot = message.slotKey ?? message.id;
      if (slots.has(slot)) this.#fail("slot", `two rows share the key ${slot} in ${list(rows)}`);
      slots.add(slot);
      for (const part of message.parts) {
        if (part.kind !== "tool") continue;
        if (calls.has(part.callId)) this.#fail("call-twice", `${part.callId} is shown twice in ${list(rows)}`);
        calls.add(part.callId);
      }
      if (!isClear(shown)) continue;
      // What omp took of two messages sent, and in what order, the phone hears later.
      const sent = message.id.startsWith("local:");
      // With frames lost, word that omp took it can be among them. The file says it, once read.
      if (sent && state.transcript.adrift && during !== "rest") continue;
      if (last && row.seq <= last.row.seq && !(sent && last.sent)) this.#fail("order", `${row.uid} is shown after ${last.row.uid} in ${list(rows)}`);
      last = { row, sent };
    }
    const { before } = this;
    if (before && before.visit === phone.visit && document.visibilityState === "visible" && !phone.isLeaving && !before.isLeaving)
      this.#kept(before, seen, rows, state, during);
    phone.paint();
    this.before = {
      visit: phone.visit, isLeaving: phone.isLeaving, top: state.historyCursor, last: state.transcript.lines.findLast((line) => /^e\d/.test(line.id))?.id ?? "", seen, list: list(rows),
      rows: new Map(rows.flatMap(({ row }) => (row ? [[row.uid, row]] : []))),
      visible: phone.visible(), isPlaceless: state.transcript.to === 0,
    };
  }
  /** Nothing that was shown may go, unless omp took it back or the window shed an end nobody was looking at. */
  #kept(before, seen, rows, state, during) {
    const { phone } = this;
    const held = [...seen].flatMap(([uid, message]) => message.id.startsWith("local:") ? [] : before.rows.get(uid)?.seq ?? []);
    const oldest = Math.min(...held), newest = Math.max(...held);
    // A copy the release before left says nothing of where its rows stand. The first page read takes its place, and what was above that is read again.
    if (before.isPlaceless) return;
    // Following a chat that has moved on past what was held, with lines between that nobody has read.
    // Told by the ids, which count up: a rewrite in between moves every offset.
    if (phone.following && (state.transcript.lines.find((line) => line.id)?.id ?? "") > before.last) return;
    for (const [uid, was] of before.seen) {
      const now = seen.get(uid);
      if (now) {
        if (now.role === "assistant" && now.text.length < was.text.length && !before.rows.get(uid).refused)
          this.#fail("shorter", `${uid} lost text (${was.text.length} to ${now.text.length}) in ${list(rows)}`);
        continue;
      }
      const row = before.rows.get(uid);
      if (row.gone) continue;
      // Until the phone hears that omp took it, a message sent from it can move between the transcript and the bar.
      if (was.id.startsWith("local:") && (phone.queued(was.id.slice(6)) || phone.hasTwin(row))) continue;
      // omp starts on one in its hand at once.
      if (was.id.startsWith("local:") && this.omp.waiting.some((prompt) => was.id === `local:${prompt.command}`)) continue;
      // One sent to the original, which the copy has taken.
      if (was.id.startsWith("local:") && !row.unsent && phone.path !== this.daemon.path) continue;
      if (row.unsent) {
        if (!this.#accounted(uid, seen)) this.#fail("lost-send", `${uid} disappeared during ${during} from ${list(rows)}`);
        continue;
      }
      // A reply heard and not read yet stood right under older rows, or above newer ones, with work nobody had read between
      // them. What is held now ends above it, or starts below it, and says so.
      if (!was.sourceEntryId && !phone.following && (state.evictedBottom > 0 || row.seq < oldest && state.historyCursor !== null)) continue;
      const change = `${uid} during ${during}: ${before.list} became ${list(rows)}`;
      const box = before.visible.find((uids) => uids.includes(uid));
      if (box && !box.some((other) => seen.has(other))) this.#fail("gone", `left the screen, ${change}`);
      // Out of sight, or folded into a row that stays, the window may shed either end as long as it says so.
      else if (!(row.seq < oldest && state.historyCursor !== null && state.historyCursor !== before.top) && !(row.seq > newest && state.evictedBottom > 0 && !phone.following))
        this.#fail("reload", `let go without being counted, ${change}`);
    }
    const { reading } = phone;
    if (reading?.some((uid) => before.seen.has(uid)) && !reading.some((uid) => seen.has(uid) || before.rows.get(uid)?.gone))
      this.#fail("place", `the reader's row ${reading.at(-1)} is gone during ${during}`);
  }
  /** A message sent from the phone may leave the transcript only for the queue bar, or by becoming its saved row. omp starts on one in its hand at once. */
  #accounted(uid, seen = new Map(this.phone.rows().flatMap(({ row, message }) => row ? [[row.uid, message]] : []))) {
    const command = uid.slice(6);
    const row = this.omp.rows.find((other) => other.command === command);
    return seen.has(uid) || row && (row.gone || seen.has(row.uid) || !this.#isHeld(row.uid)) || this.phone.queued(command) || this.#isAway(command) || this.#isOver(command)
      || this.omp.waiting.some((prompt) => prompt.command === command);
  }
  /** It will never have a row: taken back, or run without one. One that omp died with has its words here and nowhere else. */
  #isOver(command) {
    return this.phone.takenBack.has(command) || ["ran", "withdrawn"].includes(this.omp.fate(command));
  }
  /** What omp has once it left for a copy is there, be it still in the queue, and need not show in the original. */
  #isAway(command) {
    return this.phone.path !== this.daemon.path && this.omp.progress(command) !== null;
  }
  /** Whether the window reaches a line of the file. */
  #isHeld(id) {
    const { lines, gap } = this.phone.store.getState().transcript;
    const at = lines.findIndex((line) => line.id === id);
    return at >= 0 && (gap < 0 || at < gap);
  }

  /** With nothing left to arrive, what is held is a run of the conversation with nothing missing or stale. */
  rest(where) {
    const { phone } = this;
    if (!phone.open) return;
    this.check("rest");
    const omp = this.daemon.file(phone.path), runs = this.daemon.runs(phone.path);
    const state = phone.store.getState(), rows = phone.rows(), truth = omp.truth();
    this.#sends(rows, where);
    // A reply with nothing in it yet is not shown, and a desktop keeps one to itself while nobody
    // watches, so a reply already under way may have to wait for its next word.
    const unheard = omp.live && truth.at(-1)?.uid === omp.live.id && (this.owner === "bridge" || !this.daemon.knows(omp.live.message));
    const due = truth.length - (unheard ? 1 : 0);
    if (state.connection !== "open") this.#fail("offline", `the link never came back ${where}`);
    if (state.isOpening) this.#fail("opening", `the chat never finished opening ${where}`);
    if (state.loadingEarlier) this.#fail("loading", `an earlier page never finished ${where}`);
    const at = new Map(truth.map((row, index) => [row.uid, index]));
    // Which rows a tree move left behind, the newest line says. A chat that stops short of it, and says so, shows the branch it was on there.
    const { to, behind } = state.transcript;
    const known = behind ? new Set(this.app.filterAbandoned(omp.lines.filter((line) => line.end <= to).map((line) => line.entry)).kept.map((entry) => entry.id)) : null;
    let previous = null;
    for (const shown of rows) {
      const { row, message } = shown;
      if (!row || row.unsent) continue;
      // omp writes no empty failure, and nothing of what it was saying as its process died. Such a reply is on screen for
      // as long as nothing newer has been written.
      if (row.fleeting && !row.gone || row.isCut && !message.sourceEntryId) continue;
      if (!at.has(row.uid)) {
        // What omp was saying as it left for a copy may stand here until the chat is opened again.
        if (phone.path !== this.daemon.path && !message.sourceEntryId || known?.has(row.uid)) continue;
        this.#fail("ghost", `${row.uid} is no longer in the conversation ${where}, in ${list(rows)}`);
        continue;
      }
      const index = at.get(row.uid);
      if (previous !== null && index > previous + 1)
        this.#fail("hole", `${truth.slice(previous + 1, index).map((other) => other.uid).join(" ")} missing ${where} from ${list(rows)}`);
      previous = index;
    }
    if (due > 0 && rows.length === 0) this.#fail("empty", `nothing is shown ${where}`);
    if (phone.following) {
      if (state.evictedBottom > 0) this.#fail("short", `the newest ${state.evictedBottom} rows were dropped while following ${where}`);
      if ((previous ?? -1) < due - 1) this.#fail("behind", `${truth.slice((previous ?? -1) + 1, due).map((row) => row.uid).join(" ")} never arrived ${where}: ${list(rows)}`);
    }
    const first = rows.find(({ row }) => row && !row.unsent)?.row;
    if (state.historyCursor === null && first && at.get(first.uid) !== 0)
      this.#fail("top", `history says it is complete ${where} but starts at ${first.uid}`);
    this.#contents(rows, where);
    // The daemon's word, not omp's: it can lose a turn's start itself, and the phone cannot know better.
    if (state.agentWorking !== runs) this.#fail("working", `the chat says working=${state.agentWorking} ${where}`);
    if (!omp.running && !runs && state.streamingMessage) this.#fail("unfinished", `a reply is still being written ${where}, after omp stopped`);
  }
  /**
   * Every message sent from this chat has a place: its row, a bubble, the bar or omp's own queue. Two with the same
   * words can stand for one another, so places are counted by the words. One sent to an original stands there until
   * omp takes it, and in the copy from then on.
   */
  #sends(rows, where) {
    const { phone } = this, { pending } = phone.shown(), { steering, followUp } = phone.store.getState().queuedMessages;
    const taken = new Map(this.omp.rows.flatMap((row) => row.command ? [[row.command, row]] : []));
    const saved = new Set(rows.flatMap(({ row, message }) => row && !message.id.startsWith("local:") ? [row.uid] : []));
    const sent = new Map();
    for (const [command, path] of phone.sentTo) if (path === phone.path) {
      const words = phone.sent.get(command);
      sent.set(words, [...sent.get(words) ?? [], command]);
    }
    for (const [words, commands] of sent) {
      // Somebody at the computer wrote the same. Which of the two omp died with, nobody can say.
      if (commands.some((command) => this.omp.fate(command) === "lost") && this.omp.rows.some((row) => !row.command && row.words === words)) continue;
      const places = [...rows.flatMap(({ message }) => message.id.startsWith("local:") ? message.text : []), ...pending.map((entry) => entry.text)];
      const chips = [...steering, ...followUp].filter((other) => other === chip({ text: words })).length;
      const isPlaced = (row) => row && !row.isCut && (row.gone || saved.has(row.uid) || !this.#isHeld(row.uid));
      const placed = chips + places.filter((other) => other === words).length + commands.filter((command) => this.#isAway(command) || this.#isOver(command) || isPlaced(taken.get(command))).length;
      if (placed < commands.length) this.#fail("lost-send", `${commands.join(" or ")} is nowhere ${where}: ${list(rows)}`);
    }
    for (const { row, message } of rows) {
      const command = message.id.startsWith("local:") ? message.id.slice(6) : null;
      if (command && (phone.takenBack.has(command) || this.omp.fate(command) === "withdrawn") && !phone.hasTwin(row)) this.#fail("taken-back", `${command} was taken back and is still shown ${where}: ${list(rows)}`);
    }
    for (const { commandId } of pending) {
      const row = taken.get(commandId);
      if (row && !row.isCut && !phone.hasTwin(row)) this.#fail("stuck-send", `${row.uid} is shown as waiting ${where}, though omp has it: ${list(rows)}`);
    }
  }
  /** Each held row against the same row read fresh from the file. */
  #contents(rows, where) {
    const { app } = this, omp = this.daemon.file(this.phone.path);
    const saved = app.filterAbandoned(omp.lines.map((line) => line.entry)).kept;
    const fresh = new Map(app.entriesToTranscript(saved).messages.map((message) => [message.sourceEntryId, message]));
    const live = omp.live && app.entriesToTranscript([{ type: "message", id: omp.live.id, message: omp.live.message }]).messages[0];
    // What the daemon lost to `lag` no phone can show until omp says more.
    if (live && this.daemon.knows(omp.live.message)) fresh.set(omp.live.id, live);
    // A tool's result is a line of its own: past the end of the window it is not known yet.
    const unread = new Set(omp.lines.flatMap(({ entry }) => entry.message?.role === "toolResult" && !this.#isHeld(entry.id) ? entry.message.toolCallId : []));
    // How a call went as omp left for a copy, the original's file never says. Nor does one that ended as the process died.
    const unsaid = ({ callId }) => this.phone.path !== this.daemon.path || this.omp.lost.has(callId);
    const outline = (message, shown) => message.parts.map((part, index) => part.kind !== "tool" ? part.kind
      : `${part.callId}:${unread.has(part.callId) && shown.parts[index]?.state === "running" ? "running"
        : part.state === "running" && unsaid(part) ? shown.parts[index]?.state : part.state}`).join(" ");
    for (const { message, row } of rows) {
      const want = row && fresh.get(row.uid);
      if (!want) continue;
      if (message.text !== want.text) this.#fail("text", `${row.uid} reads ${JSON.stringify(message.text.slice(-60))} ${where}, omp wrote ${JSON.stringify(want.text.slice(-60))}`);
      if (omp.running) continue;
      if (outline(message, message) !== outline(want, message))
        this.#fail("parts", `${row.uid} shows [${outline(message, message)}] ${where}, omp wrote [${outline(want, message)}]`);
      if ((message.errorMessage ?? null) !== (want.errorMessage ?? null)) this.#fail("outcome", `${row.uid} lost its outcome ${where}`);
    }
  }

  /** Read back to the first row and forward to the last, as a reader would. */
  async walk() {
    const { phone } = this;
    if (!phone.open) return;
    for (let n = 0; ; n++) {
      if (n === 80) return this.#fail("endless", "the top of the chat is never reached");
      const { historyCursor } = phone.store.getState();
      this.#scroll(-1e9);
      await this.settle(400);
      this.rest("on the way up");
      if (historyCursor === null) break;
    }
    for (let n = 0; !phone.atEnd; n++) {
      if (n === 80) return this.#fail("endless", "the end of the chat is never reached");
      this.#scroll(1e9);
      await this.settle(400);
      this.rest("on the way down");
    }
  }
}

// ---- one run -------------------------------------------------------------------------

/**
 * Run a schedule, let it settle, end the turn, then read the chat from top to
 * bottom. Resolves to null, or to the first promise broken and the operation
 * it broke on. With `survey`, resolves to every kind broken: code to detail.
 */
export async function run({ profile, ops }, { trace, log, survey = false } = {}) {
  const { app, token, path, age } = await freshPhone(ops.length);
  const omp = new SimOmp(PROVIDERS[profile.provider]);
  const daemon = new SimDaemon({ omp, path, owner: profile.owner, cap: profile.queue });
  const phone = new Phone({ app, token, path, omp, cap: profile.window });
  const found = survey ? new Map() : null;
  const replay = new Replay({ app, path, age, phone, omp, daemon, owner: profile.owner, log, found });
  let at = -1;
  const crash = (error) => replay.errors.push(error);
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  try {
    for (const op of ops) {
      at += 1;
      await replay.apply(op);
      trace?.(op, replay);
    }
    at = "rest";
    if (!phone.open) phone.enter();
    await replay.settle();
    replay.rest("at rest");
    await replay.conclude(profile.steady);
    await replay.settle();
    replay.rest("once the turn ended");
    at = "walk";
    await replay.walk();
    return found;
  } catch (error) {
    if (!(error instanceof Broken)) throw error;
    return { code: error.code, message: error.message, at };
  } finally {
    process.off("uncaughtException", crash);
    process.off("unhandledRejection", crash);
    phone.controller.dispose();
    // An answer that never comes would be waited for by the next replay, in the modules they share.
    for (const request of replay.requests) request.reject(new TypeError("Failed to fetch"));
    await drained();
    clock.reset();
  }
}

// ---- schedules -----------------------------------------------------------------------

/** Numbers short enough to print, so a printed schedule is the schedule. */
function dice(seed) {
  const next = prng(seed);
  const roll = () => Math.floor(next() * 1e6) / 1e6;
  return { roll, upTo: (max) => 1 + Math.floor(roll() * max), pick: (...values) => values[Math.floor(roll() * values.length)] };
}

/** A link that loses nothing and keeps up, with a reader who scrolls about. */
export function calm(seed) {
  const { roll, upTo, pick } = dice(seed);
  const profile = { provider: Math.floor(roll() * PROVIDERS.length), owner: pick("child", "bridge"), window: 200, queue: 64, steady: true };
  const ops = [];
  for (let i = upTo(12); i > 1; i--) ops.push(["past", roll(), 0]);
  ops.push(["open"], ["flow"], ["flow"]);
  for (let i = 40; i > 0; i--) {
    ops.push(["omp", roll()], ["flow"]);
    if (roll() < 0.1) ops.push(["scroll", roll() < 0.6 ? -upTo(2500) : upTo(3000)], ["flow"]);
  }
  return { profile, ops };
}

/** Everything the link, the phone and its reader can do to a conversation. `away`: mostly, omp works on for hours without them. */
export function schedule(seed, away = false) {
  const { roll, upTo, pick } = dice(seed);
  const profile = {
    provider: Math.floor(roll() * PROVIDERS.length),
    owner: pick("child", "bridge"),
    window: roll() < 0.25 ? 100 : 200,
    queue: pick(6, 16, 64, 64),
    steady: roll() < 0.6,
  };
  const ops = [];
  const op = (...parts) => ops.push(parts);
  const size = roll();
  const turns = size < 0.6 ? Math.floor(roll() * 8) : size < 0.9 ? 8 + Math.floor(roll() * 30) : 40 + Math.floor(roll() * 60);
  for (let i = 0; i < turns; i++) op("past", roll(), roll() < 0.04 ? upTo(120) : 0);
  op("open");

  // Delivery of what is on its way, in some order and not all of it.
  const some = () => {
    for (let i = upTo(4); i > 0; i--) {
      const x = roll();
      if (x < 0.22) op("route", upTo(6));
      else if (x < 0.4) op("watch");
      else if (x < 0.7) op("wire", upTo(6));
      else if (x < 0.76) op("decode");
      else if (x < 0.96) op("http", roll(), roll() < 0.35 ? 0 : roll() < 0.93 ? 1 : 2);
      else op("wait", pick(20, 100, 300, 900, 1600));
    }
  };
  const talk = (max) => {
    for (let i = upTo(max); i > 0; i--) {
      op("omp", roll());
      if (roll() < 0.5) some();
    }
  };
  const scenes = [
    [6, () => talk(8)],
    [4, () => op("flow")],
    [2, () => { op("wait", pick(50, 200, 800, 2000, 5000)); some(); }],
    [1.5, () => { op("hide"); talk(6); op(pick("sleep", "wait"), pick(200, 1500, 4000, 30_000, 70_000)); some(); op("show"); some(); }],
    [1.2, () => { op("leave"); talk(6); if (roll() < 0.3) op("kill"); op("open"); some(); }],
    [0.5, () => { op("kill"); talk(3); op("open"); some(); }],
    [1.2, () => { op("drop"); talk(3); some(); }],
    [0.3, () => { op("mute"); talk(4); some(); }],
    [0.5, () => { op("net"); some(); }],
    [0.6, () => { op("lag"); some(); }],
    [0.4, () => { op("repeat"); some(); }],
    [1.2, () => { op("send", roll(), roll()); some(); }],
    [0.3, () => { op("stop"); some(); }],
    [1.8, () => { for (let i = upTo(4); i > 0; i--) { op("scroll", -upTo(2500)); some(); } }],
    [1, () => { for (let i = upTo(3); i > 0; i--) { op("scroll", upTo(3000)); some(); } }],
    [0.5, () => { op("latest"); some(); }],
    [0.6, () => { op("finish", roll()); if (roll() < 0.5) op("flow"); op("move", roll(), roll() < 0.4 ? 1 : 0); talk(3); }],
    [0.4, () => { op("finish", roll()); op("compact"); some(); }],
    [0.3, () => { op("finish", roll()); op("prune"); talk(2); }],
    [0.5, () => { if (roll() < 0.5) op("send", roll(), roll()); op("copy"); some(); if (roll() < 0.4) { talk(3); op("other"); some(); } }],
    // More lines than one page, or than a catch-up reads.
    [0.5, () => {
      if (roll() < 0.3) op("send", roll(), roll());
      op(pick("leave", "drop", "hide", "lag"));
      op("finish", roll());
      op("past", roll(), pick(70, 90, 350));
      if (roll() < 0.3) talk(6);
      op("show");
      op("open");
      some();
      if (roll() < 0.5) op("scroll", (roll() < 0.6 ? -1 : 1) * upTo(1500));
      some();
    }],
    [0.6, () => { op("command", roll(), roll()); some(); }],
    [0.6, () => { op(pick("send", "send", "command"), roll(), roll()); some(); op("take-back", roll(), roll() < 0.5 ? 1 : 0); some(); }],
    [0.3, () => { op("leave"); talk(4); op("boot", roll() < 0.5 ? 1 : 0); op("open"); some(); }],
    [0.3, () => { op(pick("crash", "restart")); some(); }],
  ];
  // Each seed leans on some scenes and leaves others out, so rare pairs meet.
  const weights = scenes.map(([weight]) => weight * (roll() < 0.35 ? 0 : 0.3 + 2 * roll()));
  weights[0] = Math.max(weights[0], 1);
  weights[1] = Math.max(weights[1], 0.5);
  if (away) weights[scenes.length - 5] = 6;
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 4 + upTo(24); i > 0; i--) {
    let x = roll() * total, at = 0;
    while (x > weights[at]) x -= weights[at++];
    scenes[at][1]();
  }
  return { profile, ops };
}

/** The shortest schedule found that still breaks the same promise. */
export async function shrink({ profile, ops }, code, { budget = 1500 } = {}) {
  let runs = 0, kept = ops;
  const without = async (from, size) => {
    const ops = [...kept.slice(0, from), ...kept.slice(from + size)];
    if (runs++ >= budget || (await run({ profile, ops }))?.code !== code) return false;
    kept = ops;
    return true;
  };
  for (let size = Math.ceil(kept.length / 2); size > 1; size = Math.ceil(size / 2))
    for (let from = 0; from < kept.length;) if (!(await without(from, size))) from += size;
  // Single operations until none can go: a late removal often frees an early one.
  for (let before = Infinity; kept.length < before;) {
    before = kept.length;
    for (let from = 0; from < kept.length;) if (!(await without(from, 1))) from += 1;
  }
  return { profile, ops: kept };
}

/** A schedule as JSON that `run` takes back unchanged, one operation to a line. */
export function print({ profile, ops }) {
  return `{ "profile": ${JSON.stringify(profile)}, "ops": [\n${ops.map((op) => `  ${JSON.stringify(op)}`).join(",\n")}\n] }`;
}
