// The phone in a replay: the shipped controller and store, what the chat
// screen would show of them, and a reader with a place on that screen.
//
// Only the reader is a model. Rows go through the same projections the screen
// uses, and the page loaders fire by the rules in LoadEarlier.tsx and
// LoadLater.tsx, from heights that are invented but sized like a real chat's
// (a folded run of a hundred steps is one short row).
import { clock } from "./browser.mjs";

const SCREEN = 720;
const GAP = 12;
/** LoadEarlier.tsx and LoadLater.tsx: preload distances, opening fill and pages per gesture. */
const EARLIER_PX = 1200, FILL_PX = 120, LATER_PX = 2400, PAGES = 4, FILL_PAGES = 20;
/** ChatScreen.tsx holds an unconfirmed file echo back this long. */
const ECHO_HOLD_MS = 750;

function height(item) {
  if (item.kind === "message") return item.message.role === "user" ? 64 : 90 + Math.min(600, Math.floor(item.message.text.length / 8));
  return item.kind === "run" ? 44 : 28;
}

export class Phone {
  /** Set when an open begins, so what the last visit showed is not held against this one. */
  visit = 0;
  open = false;
  following = true;
  /** The reader asked for the newest messages: the window may be replaced under them. */
  jumping = false;
  #app;
  #token;
  #path;
  #omp;
  #cap;
  #known = 0;
  #byUid = new Map();
  #byKey = new Map();
  #byCommand = new Map();
  #sent = new Map();
  #anchor = null;
  #heading = null;
  #earlierPages = 0;
  #laterPages = 0;
  #earlierFailed = false;
  #laterFailed = false;
  #laterLoading = false;
  #echo = null;
  #echoSince = 0;
  #timeline = [];

  constructor({ app, token, path, omp, cap }) {
    this.#app = app;
    this.#token = token;
    this.#path = path;
    this.#omp = omp;
    this.#cap = cap;
    this.start();
  }

  /** A cold start: new controller and store over whatever the last one saved. */
  start() {
    this.store = this.#app.createOmpStore();
    this.controller = new this.#app.OmpSessionController(this.store, this.#token, "http://daemon.test");
    this.controller.windowMessages = this.#cap;
  }
  kill() {
    this.controller.dispose();
    this.open = false;
    this.start();
  }
  enter() {
    this.visit += 1;
    this.open = true;
    this.following = true;
    this.jumping = false;
    this.#anchor = null;
    this.#heading = null;
    this.#earlierPages = this.#laterPages = 0;
    this.#earlierFailed = this.#laterFailed = this.#laterLoading = false;
    this.#timeline = [];
    void this.controller.openSession(this.#path);
    this.controller.setViewportMetrics(() => ({ scrollHeight: this.#layout().total, clientHeight: SCREEN }));
  }
  leave() {
    this.open = false;
    this.controller.setViewportMetrics(null);
    this.controller.closeSession();
  }

  // ---- what is on the screen ---------------------------------------------------

  /** Which of omp's rows a held message is. Null for one omp never made. */
  identify(message) {
    const { rows } = this.#omp;
    for (; this.#known < rows.length; this.#known++) {
      const row = rows[this.#known];
      this.#byUid.set(row.uid, row);
      if (row.key) this.#byKey.set(row.key, row);
      if (row.started) this.#byKey.set(row.started, row);
      if (row.command) this.#byCommand.set(row.command, row);
    }
    // A live reply borrows its provider's id as its entry id until the file names it.
    if (message.sourceEntryId && !message.id.startsWith("live:")) return this.#byUid.get(message.sourceEntryId) ?? null;
    if (message.id.startsWith("local:")) {
      const command = message.id.slice(6);
      const row = this.#byCommand.get(command);
      if (row) return row;
      if (!this.#sent.has(command)) this.#sent.set(command, { uid: message.id, seq: 1e9 + this.#sent.size, role: "user", gone: false, unsent: true });
      return this.#sent.get(command);
    }
    return (message.responseKey && this.#byKey.get(message.responseKey)) || null;
  }

  /** The transcript as ChatScreen.tsx projects it: the held rows, then the reply being written. */
  shown() {
    const { app } = { app: this.#app };
    const state = this.store.getState();
    let { messages } = state;
    const echo = state.pendingFileEcho();
    if (echo !== this.#echo) {
      this.#echo = echo;
      this.#echoSince = clock.now;
    }
    if (echo && clock.now - this.#echoSince < ECHO_HOLD_MS && messages.at(-1) === echo) messages = messages.slice(0, -1);
    const scope = this.controller.getReceiptScope();
    const outbox = scope ? this.controller.getSavedPrompts() : [];
    messages = app.projectPendingIntents(messages, outbox, state.sessionPath, scope, this.controller, "browser", state.queuedMessages, this.controller.getClockShift()).messages;
    messages = app.hideMidStreamEchoes(app.hideHeldEchoes(messages, state.queuedMessages, outbox), state.streamEchoBaseline, outbox);
    const live = state.streamingMessage;
    if (!live || app.streamingOwner(state.messages, live)) return { messages, live: null };
    const visible = app.visibleStreamingMessage(state.messages, live);
    return { messages, live: visible && (visible.text || visible.parts.length > 0 || visible.errorMessage) ? visible : null };
  }
  rows() {
    const { messages, live } = this.shown();
    return (live ? [...messages, live] : messages).map((message) => ({ message, row: this.identify(message) }));
  }

  #layout() {
    const { messages, live } = this.shown();
    this.#timeline = this.#app.buildTimeline(live ? [...messages, live] : messages, this.#timeline);
    let top = 0;
    const items = this.#timeline.map((item) => {
      const box = { item, top, height: height(item) };
      top += box.height + GAP;
      return box;
    });
    return { items, total: top };
  }
  #members(item) {
    if (item.kind === "message") return [item.message];
    return item.kind === "run" || item.kind === "retry" ? item.messages : [];
  }
  /** The reader's place as a scroll offset, in the layout as it stands. */
  #scroll(layout) {
    const end = Math.max(0, layout.total - SCREEN);
    if (this.following || !this.#anchor) return end;
    const box = layout.items.find(({ item }) => this.#members(item).some((message) => this.identify(message)?.uid === this.#anchor.uid));
    return box ? Math.min(end, Math.max(0, box.top + this.#anchor.offset)) : end;
  }
  /** The rows whose boxes are on the screen: a folded run counts by its last step, the one its row is named after. */
  visible() {
    const layout = this.#layout(), top = this.#scroll(layout);
    const seen = [];
    for (const box of layout.items) {
      if (box.top + box.height <= top || box.top >= top + SCREEN) continue;
      const last = this.#members(box.item).at(-1);
      const row = last && this.identify(last);
      if (row) seen.push(row);
    }
    return seen;
  }
  get reading() {
    return this.following ? null : this.#anchor?.uid ?? null;
  }

  // ---- what the reader does -----------------------------------------------------

  /** Scroll by `px`, as far as the held rows go. */
  scroll(px) {
    if (!this.open) return;
    this.#heading = px < 0 ? "up" : "down";
    this.#earlierPages = this.#laterPages = 0;
    this.#earlierFailed = this.#laterFailed = false;
    this.#move(px);
    this.observe();
  }
  #move(px) {
    const layout = this.#layout();
    const end = Math.max(0, layout.total - SCREEN);
    const top = Math.min(end, Math.max(0, this.#scroll(layout) + px));
    const { evictedBottom } = this.store.getState();
    // The viewport follows again once a reader heading down is at the end.
    if (end - top <= 24 && px >= 0 && evictedBottom === 0) this.following = true;
    else if (px < 0 || end - top > 24) this.#hold(layout, top);
    this.#report(layout, top);
  }
  #hold(layout, top) {
    for (const box of layout.items) {
      const last = this.#members(box.item).at(-1);
      const row = last && this.identify(last);
      if (!row || row.unsent || box.top + box.height <= top) continue;
      this.following = false;
      this.#anchor = { uid: row.uid, offset: top - box.top };
      return;
    }
  }
  /** ChatScreen.tsx's scroll listener. */
  #report(layout, top) {
    const overflows = layout.total > SCREEN + 48;
    this.controller.setAtBottom(
      overflows ? top + SCREEN >= layout.total - 48 : top > 0,
      overflows ? top + SCREEN / 2 >= layout.total / 2 : false,
    );
  }
  /** The down button. */
  latest() {
    if (!this.open || this.jumping) return;
    const visit = this.visit;
    this.jumping = true;
    const arrive = (ok) => {
      if (visit !== this.visit) return;
      this.jumping = false;
      if (ok || this.store.getState().evictedBottom === 0) {
        this.following = true;
        const layout = this.#layout();
        this.#report(layout, Math.max(0, layout.total - SCREEN));
      }
    };
    if (this.store.getState().evictedBottom === 0) arrive(true);
    else void this.controller.jumpToLatest(() => visit === this.visit).then(arrive);
  }
  /** What the loaders' observers do between gestures. */
  observe() {
    if (!this.open || this.jumping) return;
    const state = this.store.getState();
    if (state.messages.length === 0) return;
    const layout = this.#layout(), top = this.#scroll(layout), { total } = layout;
    const hasEarlier = state.historyCursor !== null || state.evictedTop !== null;
    const full = total > SCREEN + FILL_PX;
    if (hasEarlier && !state.loadingEarlier && !this.#earlierFailed && top <= EARLIER_PX && this.#heading !== "down"
      && !(this.following && full) && this.#earlierPages < (total > SCREEN + 48 ? PAGES : FILL_PAGES)) {
      this.#earlierPages += 1;
      const visit = this.visit;
      const asked = state.evictedTop ? this.controller.reloadEvictedTop() : this.controller.loadEarlier();
      void asked.then((ok) => { if (visit === this.visit && ok === false) this.#earlierFailed = true; });
    }
    if (state.evictedBottom > 0 && !this.#laterLoading && !this.#laterFailed && this.#heading === "down"
      && total - top - SCREEN <= LATER_PX && this.#laterPages < PAGES) {
      this.#laterPages += 1;
      this.#laterLoading = true;
      const visit = this.visit;
      void this.controller.advanceToLive().then((ok) => {
        if (visit !== this.visit) return;
        this.#laterLoading = false;
        if (ok === false) this.#laterFailed = true;
      });
    }
  }
}
