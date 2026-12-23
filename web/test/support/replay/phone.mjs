// The phone in a replay: the shipped controller and store, what the chat
// screen would show of them, and a reader with a place on that screen.
//
// Only the reader is a model. Rows go through the same projections the screen
// uses, and the page loaders fire by the rules in LoadEarlier.tsx and
// LoadLater.tsx, from heights that are invented but sized like a real chat's
// (a folded run of a hundred steps is one short row).
import { chip } from "./omp.mjs";

const SCREEN = 720;
const GAP = 12;
/** transcript-viewport.tsx: the pull that leaves the end, and how near it a reader heading down is taken along again. */
const ESCAPE_PX = 12, RELOCK_PX = 24;
/** LoadEarlier.tsx and LoadLater.tsx: preload distances, opening fill and pages per gesture. */
const EARLIER_PX = 1200, FILL_PX = 120, LATER_PX = 2400, PAGES = 4, FILL_PAGES = 20;

function height(item) {
  if (item.kind === "message") return item.message.role === "user" ? 64 : 90 + Math.min(600, Math.floor(item.message.text.length / 8));
  return item.kind === "run" ? 44 : 28;
}

export class Phone {
  /** Set when an open begins, so what the last visit showed is not held against this one. */
  visit = 0;
  open = false;
  following = true;
  /** The chat on the screen. */
  path;
  /** Every message sent from here, in order: command to words. */
  sent = new Map();
  /** The chat each was sent to. */
  sentTo = new Map();
  /** Those taken back before they left. */
  takenBack = new Set();
  /** What was on the screen when the last gesture ended. */
  arrived = [];
  /** The reader asked for the newest messages: the window may be replaced under them. */
  jumping = false;
  #app;
  #token;
  #origin;
  #omp;
  #cap;
  #known = 0;
  #byUid = new Map();
  #byKey = new Map();
  #byCommand = new Map();
  #unsent = new Map();
  #anchor = null;
  #heading = null;
  #earlierPages = 0;
  #laterPages = 0;
  #earlierFailed = false;
  #laterFailed = false;
  #laterLoading = false;
  #connected = false;
  #timeline = [];
  /** The view goes along with what comes (`isFollowing`), whether or not the chat holds its newest rows. */
  #follows = true;
  /** The reader last moved up by hand (chat/viewport-report.ts). */
  #wentUp = false;
  /** The message sent from here that stood last when the screen was drawn. */
  #echo = null;
  /** He has sent something from further up, and the end is on its way. */
  #goesAlong = false;
  /** The screen as last drawn: where it is, how much there is, and the entries nearest its top and bottom edge. */
  #drawn = null;

  constructor({ app, token, path, omp, cap }) {
    this.#app = app;
    this.#token = token;
    this.path = this.#origin = path;
    this.#omp = omp;
    this.#cap = cap;
    this.start();
  }

  /** A cold start: new controller and store over whatever the last one saved. */
  start() {
    this.store = this.#app.createOmpStore();
    this.controller = new this.#app.OmpSessionController(this.store, this.#token, "http://daemon.test");
    this.controller.pages.windowMessages = this.#cap;
  }
  kill() {
    this.controller.dispose();
    this.open = false;
    this.start();
  }
  enter(path = this.path) {
    this.#arrive(path);
    this.open = true;
    void this.controller.openSession(path);
    this.controller.setViewportMetrics(() => this.#drawn && ({
      scrollHeight: this.#drawn.height, clientHeight: SCREEN,
      awaitsNewest: this.#follows || !this.#wentUp && this.#drawn.height - this.#drawn.top - SCREEN <= 2,
      onScreen: () => this.#drawn.onScreen,
    }));
  }
  /** Where the app itself takes the reader: to the copy omp went on in, and to what he sends. */
  follow() {
    const { sessionPath, evictedBottom } = this.store.getState();
    if (this.open && sessionPath && sessionPath !== this.path) this.#arrive(sessionPath);
    if (!this.open) return;
    // SendAnchor.tsx: a message just sent takes its sender along to where it stands.
    const tail = this.shown().messages.at(-1), echo = tail?.id.startsWith("local:") ? tail.id : null;
    if (evictedBottom === 0 && (this.#goesAlong || echo && this.#drawn && echo !== this.#echo)) {
      this.following = this.#follows = true;
      this.#wentUp = this.#goesAlong = false;
    }
    this.#echo = echo;
  }
  /** Every chat has a screen of its own, and opens at its end. */
  #arrive(path) {
    this.path = path;
    this.visit += 1;
    this.following = this.#follows = true;
    this.jumping = false;
    this.#wentUp = this.#goesAlong = false;
    this.#drawn = null;
    this.#anchor = null;
    this.#heading = null;
    this.#earlierPages = this.#laterPages = 0;
    this.#earlierFailed = this.#laterFailed = this.#laterLoading = this.#connected = false;
    this.#timeline = [];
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
      if (!this.#unsent.has(command)) {
        const place = [...this.sent.keys()].indexOf(command);
        this.#unsent.set(command, { uid: message.id, seq: 1e9 + (place < 0 ? this.sent.size : place), role: "user", gone: false, unsent: true, words: message.text });
      }
      return this.#unsent.get(command);
    }
    return (message.responseKey && this.#byKey.get(message.responseKey)) || null;
  }

  /** The transcript as the chat projects it: the held rows, then the reply being written. */
  shown() {
    const app = this.#app;
    const state = this.store.getState();
    const scope = this.controller.getReceiptScope();
    const outbox = scope ? this.controller.getSavedPrompts() : [];
    for (const { commandId, text, sessionPath } of outbox) {
      this.sent.set(commandId, text);
      this.sentTo.set(commandId, sessionPath);
    }
    const { waiting, asked, live: replying } = state.transcript;
    const { messages, pending } = app.projectPendingIntents(state.messages, outbox, state.sessionPath, scope, this.controller, {
      queued: state.queuedMessages, queueHeardAt: state.queueHeardAt, clockShift: this.controller.getClockShift(), writtenAt: app.writtenAt(state.transcript), waiting, left: state.transcript.left,
      isStale: app.selectIsStale(state),
      busy: asked || replying !== null || state.evictedBottom > 0, isIdle: app.selectSessionTurn(state, state.sessionPath) === "idle",
      hasEarlier: state.historyCursor !== null, hasLater: state.evictedBottom > 0, neverArrived: state.neverArrived,
      movedOn: this.#omp.original !== null && this.path === this.#origin,
    });
    const live = state.streamingMessage;
    return { messages, pending, outbox, live: live && (live.text || live.parts.length > 0 || live.errorMessage) ? live : null };
  }
  /** Whether the bar above the composer has this message: as its own row, or as one omp says it holds. */
  queued(command) {
    const { pending } = this.shown(), { queuedMessages } = this.store.getState();
    return pending.some((entry) => entry.commandId === command)
      || [...queuedMessages.steering, ...queuedMessages.followUp].includes(chip({ text: this.sent.get(command) ?? "" }));
  }
  /** Whether another message has the same words, so that with frames missing one can be taken for the other. */
  hasTwin({ uid, words }) {
    return words !== undefined && (this.#omp.rows.some((row) => row.words === words && row.uid !== uid && row.command !== uid.slice(6))
      || [...this.sent].filter(([, text]) => text === words).length > 1);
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
    return item.messages ?? [];
  }
  /** The reader's place as a scroll offset, in the layout as it stands. */
  #scroll(layout) {
    const end = Math.max(0, layout.total - SCREEN);
    if (this.following || !this.#anchor) return end;
    const { uids, key } = this.#anchor;
    const box = layout.items.find(({ item }) => key !== undefined && item.key === key || this.#members(item).some((message) => uids.includes(this.identify(message)?.uid)));
    return box ? Math.min(end, Math.max(0, box.top + this.#anchor.offset)) : end;
  }
  /** What is on the screen, box by box: a folded run is one box for all its steps. */
  visible() {
    return this.#inView().flatMap(({ item }) => {
      const uids = this.#members(item).flatMap((message) => this.identify(message)?.uid ?? []);
      return uids.length > 0 ? [uids] : [];
    });
  }
  #inView(layout = this.#layout(), top = this.#scroll(layout)) {
    return layout.items.filter((box) => box.top + box.height > top && box.top < top + SCREEN);
  }
  /**
   * A frame is drawn. The place is measured again, since its box may have gained
   * or lost steps, and this is the screen the window asks about before it sheds.
   */
  paint() {
    if (!this.open) return;
    const layout = this.#layout(), top = this.#scroll(layout), was = this.#drawn;
    if (!this.following && this.#anchor) this.#hold(layout, top);
    // Rows are named after their lines, so what is not saved yet has no name.
    const boxes = this.#inView(layout, top).flatMap(({ item }) => {
      const saved = this.#members(item).flatMap((message) => message.id.startsWith("live:") ? [] : message.sourceEntryId ?? []);
      return saved.length > 0 ? [saved] : [];
    });
    this.#drawn = { top, height: Math.max(SCREEN, layout.total), onScreen: { first: boxes[0]?.at(-1), last: boxes.at(-1)?.[0], atEnd: top + SCREEN >= layout.total } };
    // The chat screen looks once as it opens, and at every scroll event after that.
    if (top !== was?.top) this.#report(layout, top);
  }
  /** Nothing is below the screen. */
  get atEnd() {
    return this.store.getState().evictedBottom === 0 && this.#drawn !== null && this.#drawn.onScreen.atEnd;
  }
  /** What he looks at now, he has asked to leave. */
  get isLeaving() {
    return this.jumping || this.#goesAlong;
  }
  /** The rows of the box the reader is at. */
  get reading() {
    return this.following ? null : this.#anchor?.uids ?? null;
  }

  // ---- what the reader does -----------------------------------------------------

  /** Scroll by `px`, as far as the held rows go. */
  scroll(px) {
    if (!this.open || this.#layout().total === 0 || px < 0 && px > -ESCAPE_PX) return;
    this.#heading = px < 0 ? "up" : "down";
    this.#wentUp = px < 0;
    this.#earlierPages = this.#laterPages = 0;
    this.#earlierFailed = this.#laterFailed = false;
    this.#move(px);
    this.observe();
  }
  #move(px) {
    const layout = this.#layout();
    const end = Math.max(0, layout.total - SCREEN), from = this.#scroll(layout);
    const top = Math.min(end, Math.max(0, from + px));
    // A pull leaves the end though there was nothing to scroll. Going along again takes having scrolled.
    if (px < 0) this.#follows = false;
    else if (top > from && end - top <= RELOCK_PX) this.#follows = true;
    // Heading down with the end on the screen is waiting for what comes, unless newer rows are missing there.
    this.following = px > 0 && end - top <= RELOCK_PX && (this.following || this.store.getState().evictedBottom === 0);
    if (!this.following) this.#hold(layout, top);
    this.arrived = this.visible();
    this.paint();
  }
  /** The place is held by the first message in view. A note on the model or a new day will do only where there is none. */
  #hold(layout, top) {
    const inView = this.#inView(layout, top)
      .map((box) => ({ box, uids: this.#members(box.item).flatMap((message) => message.id.startsWith("local:") ? [] : this.identify(message)?.uid ?? []) }));
    const place = inView.find(({ uids }) => uids.length > 0) ?? inView[0];
    if (!place) return;
    this.#anchor = { uids: place.uids, key: place.box.item.key, offset: top - place.box.top };
  }
  /** The scroll listener of chat/viewport-report.ts. */
  #report(layout, top) {
    const overflows = layout.total > SCREEN + 48;
    this.controller.setAtBottom(
      overflows ? top + SCREEN >= layout.total - 48 : top > 0,
      overflows ? top + SCREEN / 2 >= layout.total / 2 : false,
    );
  }
  /** A message goes out. It stands at the end, so the controller reads that where it is not held. */
  send(text, delivery) {
    this.#goesAlong = this.store.getState().evictedBottom > 0;
    return this.controller.sendPrompt(text, [], undefined, undefined, delivery);
  }
  /** QueuedMessagesBar.tsx: Edit or Remove on one of the messages in the bar. */
  async takeBack(r, edits) {
    if (!this.open) return;
    const { pending } = this.shown(), { queuedMessages } = this.store.getState();
    const rows = [
      ...pending.filter((entry) => entry.state === "saved" || entry.state === "failed").map((entry) => async () => {
        const actions = this.#app.pendingIntentActions(entry);
        if (!await (edits && entry.state === "saved" ? actions.edit(async () => undefined) : actions.cancel())) return;
        this.takenBack.add(entry.commandId);
        this.store.getState().apply({ type: "withdrawn", id: `local:${entry.commandId}` });
      }),
      ...["steering", "followUp"].flatMap((kind) => (queuedMessages[`${kind}Ids`] ?? [])
        .map((item, index) => () => this.controller.removeQueuedMessage(kind, queuedMessages[kind][index], item, edits))),
    ];
    await rows[Math.floor(r * rows.length)]?.();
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
        this.following = this.#follows = true;
      }
    };
    if (this.store.getState().evictedBottom === 0) arrive(true);
    else void this.controller.jumpToLatest(() => visit === this.visit).then(arrive);
  }
  /** Nothing is on the screen but "Tap to retry". */
  retry() {
    if (this.open && this.#earlierFailed && this.store.getState().transcript.saved.length === 0) this.#earlierFailed = false;
  }
  /** What the loaders' observers do between gestures. */
  observe() {
    if (!this.open || this.jumping) return;
    const state = this.store.getState(), connected = state.connection === "open";
    if (connected && !this.#connected) this.#earlierFailed = this.#laterFailed = false;
    this.#connected = connected;
    const historyCursor = state.awaitsComputer && !state.staleHistory ? null : state.historyCursor;
    if (state.messages.length === 0 && historyCursor === null) return;
    const layout = this.#layout(), top = this.#scroll(layout), { total } = layout;
    const full = total > SCREEN + FILL_PX, bare = state.transcript.saved.length === 0;
    if (historyCursor !== null && !state.loadingEarlier && !this.#earlierFailed && top <= EARLIER_PX && (this.#heading !== "down" || bare)
      && !(this.following && full) && (bare || this.#earlierPages < (total > SCREEN + 48 ? PAGES : FILL_PAGES))) {
      this.#earlierPages += 1;
      const visit = this.visit;
      void this.controller.loadEarlier().then((ok) => { if (visit === this.visit && ok === false) this.#earlierFailed = true; });
    }
    if (state.evictedBottom > 0 && !this.#laterLoading && !this.#laterFailed && this.#heading === "down"
      && total - top - SCREEN <= LATER_PX && this.#laterPages < PAGES) {
      this.#laterPages += 1;
      this.#laterLoading = true;
      const visit = this.visit;
      void this.controller.loadLater().then((ok) => {
        if (visit !== this.visit) return;
        this.#laterLoading = false;
        if (ok === false) this.#laterFailed = true;
      });
    }
  }
}
