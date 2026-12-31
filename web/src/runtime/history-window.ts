import { entriesToTranscript, entryToUiMessage, type UiMessage } from "../domain/messages";
import { isJsonObject, type JsonObject, type OmpActivity, type OmpEntry, type OmpHistoryPage } from "../domain/protocol";
import { replyStart } from "../domain/reply-identity";
import { timelineMarkers } from "../domain/timeline";
import { isPhoneMode } from "../platform/local-mode";
import { track } from "../platform/telemetry";
import { filterAbandoned } from "./branch-view";
import { errorMessage, type DaemonRequests } from "./daemon-requests";
import type { DurableSends } from "./durable-sends";
import type { OpeningHistoryPage } from "./history-opening";
import { saveTail, tailOf } from "./offline-cache";
import type { OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { OwnerState } from "./owner-state";
import { addMarkers, collectMarkers } from "./session-markers";
import type { StateIngress } from "./state-ingress";
import { pageOf, type TranscriptPage } from "./transcript-record";

interface HistoryResponse extends JsonObject {
  entries?: OmpEntry[];
  endOffset?: number;
  nextBefore?: number | string | null;
  more?: boolean;
  running?: boolean;
  now?: OmpActivity | null;
  at?: number;
}

/** Backward page size. The daemon defaults to 50 and hard-caps at 200. */
export const HISTORY_PAGE = 50;
/** A backward page showing fewer readable rows than this is "thin": see loadEarlier. */
const EARLIER_THIN_PAGE = 4;
/**
 * In-memory transcript cap. The phone holds a WINDOW into the session file,
 * not the file: past this many messages the far end is evicted (reloadable
 * top pages via cursor, counted bottom drops for the jump pill) and refetched
 * on demand. 400 turns × the 15k render clamp ≈ 6 MB text worst case; the
 * daemon pages any evicted span back in ~1 ms (docs/internals/performance.md F4).
 */
const MAX_WINDOW_MESSAGES = 400;
/**
 * The cap when omp runs on this phone (`isPhoneMode`): the WebView then shares
 * RAM with the proot guest and its omp children, and the low-memory killer
 * takes the whole app. Every held message stays MOUNTED (rows are
 * `content-visibility:auto`, not virtualized), so DOM, fibers and markdown
 * trees scale with this number; their text alone measured 0.8-2.4 MB for the
 * worst 400-message window of real phone-harness sessions vs 0.4-1.6 MB for
 * 200. 200 messages is still four 50-entry history pages of scrollback; the
 * rest pages back in by cursor exactly as above.
 */
const PHONE_MODE_WINDOW_MESSAGES = 200;
/**
 * How tall the held window should render, in screens, before the cap sheds its
 * far end, and how far the cap may stretch to get there (see `windowCap`).
 */
const WINDOW_TARGET_SCREENS = 6;
const WINDOW_STRETCH_MAX = 4;

/** The transcript scroller as it stands. */
export interface ViewportMetrics {
  scrollHeight: number;
  clientHeight: number;
  /** The reader is at the end for what comes next, and not among older rows. */
  awaitsNewest: boolean;
  /** The saved entries nearest its top and bottom edge, and whether its bottom is the end of what is held. */
  onScreen(): { first?: string; last?: string; atEnd: boolean };
}
const HISTORY_MAX_PAGE = 200;
/** Pages a Timeline tap may load to reach an older turn (thin pages widen to HISTORY_MAX_PAGE entries). */
const REVEAL_MAX_PAGES = 20;
/** Outcome of `revealEntry`. */
export type RevealResult = "revealed" | "off-branch" | "unreachable";

/** The wire carries byte offsets as numbers or numeric strings. */
export function normalizeOffset(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export interface HistoryWindowOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  http: DaemonRequests;
  state: StateIngress;
  owner: OwnerState;
  sends: Pick<DurableSends, "waitingSends">;
  cacheNamespace: string;
  /** The page a chat being opened still waits for. */
  openingPage: () => OpeningHistoryPage | null;
  /** The conversation went on from an earlier point, and what was held of the old branch is gone. */
  onBranchLeft: () => void;
  /** The computer answered with a page. */
  onRead: () => void;
}

/**
 * The stretch of the open chat's file that this phone holds: pages taken in at
 * either end, the far end let go past the cap, and the way to a turn or an end
 * outside it. `takePage` is where every entry of the file comes in, whichever
 * route brought it.
 *
 * What the socket missed is `HistoryRecovery`'s to read, and the first page of
 * a chat `HistoryOpening`'s.
 */
export class HistoryWindow {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly http: DaemonRequests;
  private readonly state: StateIngress;
  private readonly owner: OwnerState;
  private readonly sends: Pick<DurableSends, "waitingSends">;
  private readonly cacheNamespace: string;
  private readonly openingPage: () => OpeningHistoryPage | null;
  private readonly onBranchLeft: () => void;
  private readonly onRead: () => void;
  /** Viewport edge the reader sits at. Eviction always drops the FAR end:
   * oldest pages while at the live edge, newest while scrolled up. Reported
   * by the chat scroll listener; defaults true (open lands at the bottom). */
  private atBottom = true;
  /** The reader is in the lower half of the held window: the oldest end is the far one. */
  private lowerHalf = true;
  /** A forward read across the dropped bottom span is running (loadLater). */
  private laterInFlight = false;
  /** Transcript window cap, fixed per controller (see PHONE_MODE_WINDOW_MESSAGES). */
  private readonly windowMessages = isPhoneMode() ? PHONE_MODE_WINDOW_MESSAGES : MAX_WINDOW_MESSAGES;
  private earlierInFlight = false;
  // One speculative page, never a second transcript. The same byte offset can
  // name a different branch after a rewind, or a different visit after Back.
  private earlierPrefetch: {
    path: string;
    generation: number;
    cursor: number;
    page: Promise<OmpHistoryPage | null>;
  } | null = null;
  /** A second reveal can share the backward read already in flight. */
  private earlierFinished: Promise<void> | null = null;
  /** Temporary oldest-preserving window, released by the caller after landing. */
  private revealWindow: {
    entryId: string;
    sessionPath: string;
    generation: number;
    shouldApply: () => boolean;
  } | null = null;
  /** Entries per backward page; widens while pages come back thin (see loadEarlier). */
  private earlierLimit = HISTORY_PAGE;
  private historyAbort = new AbortController();
  /** Reads the transcript scroller's size; set by the chat screen (`setViewportMetrics`). */
  private viewportMetrics: (() => ViewportMetrics | null) | null = null;

  constructor(options: HistoryWindowOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.http = options.http;
    this.state = options.state;
    this.owner = options.owner;
    this.sends = options.sends;
    this.cacheNamespace = options.cacheNamespace;
    this.openingPage = options.openingPage;
    this.onBranchLeft = options.onBranchLeft;
    this.onRead = options.onRead;
  }

  /** Another chat is opened, or this one afresh. */
  open(): void {
    this.historyAbort.abort();
    this.earlierPrefetch = null;
    this.historyAbort = new AbortController();
    this.earlierInFlight = false;
    this.earlierFinished = null;
    this.revealWindow = null;
    this.earlierLimit = HISTORY_PAGE;
    // A fresh window opens at the live edge; the scroller reports again on mount.
    this.atBottom = true;
    this.lowerHalf = true;
    this.laterInFlight = false;
  }

  /** The chat is left. Its reads are given up, and none can start until the next is opened. */
  close(): void {
    this.historyAbort.abort();
    this.earlierPrefetch = null;
    this.earlierInFlight = false;
    this.earlierFinished = null;
    this.revealWindow = null;
    this.atBottom = true;
  }

  /** Viewport edge reporter for the chat scroll listener. Returning to the
   * bottom immediately sheds scrollback the reader left behind. `lowerHalf`:
   * the reader is in the lower half of what is held, which is when the
   * oldest end is the far one even short of the exact bottom.
   *
   * Reading back a dropped tail is LoadLater's job alone (`loadLater`),
   * paged only while the reader heads down. This reporter used to start it
   * too, on every report of the bottom, and a tool-heavy window renders so
   * short that a reader scrolling UP was "at the bottom" between pages: it
   * loaded the tail back, which shed the top LoadEarlier had just loaded,
   * which LoadEarlier loaded again, and so on for seconds after one flick. */
  setAtBottom(atBottom: boolean, lowerHalf = atBottom): void {
    const was = this.atBottom;
    this.atBottom = atBottom;
    this.lowerHalf = lowerHalf || atBottom;
    if (!atBottom || was) return;
    this.enforceWindow();
  }
  private activeRevealWindow(): boolean {
    const reveal = this.revealWindow;
    return !!reveal && this.chat.isCurrent(reveal.generation, reveal.sessionPath) && reveal.shouldApply();
  }
  setViewportMetrics(read: (() => ViewportMetrics | null) | null): void {
    this.viewportMetrics = read;
  }

  /**
   * Whether the reader is at the end of the chat, and so should have its newest rows. Asked of the view, not of the last
   * scroll event (`atBottom`): a chat that fits on the screen has none, so its end was never shown after a long absence.
   */
  awaitsNewest(): boolean {
    return this.store.getState().evictedBottom === 0 && (this.viewportMetrics?.()?.awaitsNewest ?? this.atBottom);
  }
  /** The same of a reader who looks up from the end while the file is still being read: at replies heard since, and at no row it has given. */
  staysWithNewest(): boolean {
    if (this.awaitsNewest()) return true;
    const { evictedBottom, transcript: { live, unsaved, lines } } = this.store.getState(), view = this.viewportMetrics?.();
    if (evictedBottom > 0 || !view || (!live && unsaved.length === 0)) return false;
    const { first } = view.onScreen();
    return first === undefined || !lines.some((line) => line.id === first);
  }

  /**
   * Only a streamed reply is in view. It can already be above the newest
   * page when that arrives. Find its saved line before giving up the live
   * copy. As for a Timeline jump, bound the search and hold at most a
   * window: what no longer fits can be read on the way down.
   */
  async pageAtStreamedReply(tail: OmpHistoryPage, signal?: AbortSignal): Promise<OmpHistoryPage> {
    const { path, generation } = this.chat;
    const { unsaved, live } = this.store.getState().transcript;
    const reply = unsaved.find(row => row.role === "assistant" && row.startKey) ?? live;
    if (!path || !reply?.startKey || reply.startedAt === undefined) return tail;
    let page = tail;
    for (let n = 0; n < REVEAL_MAX_PAGES; n++) {
      const before = normalizeOffset(page.nextBefore), id = page.entries[0]?.id;
      if (before === null || !id) break;
      // The copy may still be unwritten. Read back only if the page starts
      // with replies newer than this one, not on every ordinary live turn.
      const first = page.entries.find(entry => entry.message?.role === "assistant")?.message?.timestamp;
      if (typeof first !== "number" || first <= reply.startedAt) break;
      const older = await this.fetchHistory(path, { before, id, limit: Math.min(HISTORY_MAX_PAGE, this.windowMessages) }, signal);
      if (!this.chat.isCurrent(generation, path) || this.awaitsNewest() || !this.staysWithNewest() || older.lost || !older.entries.length) return tail;
      page = older.entries.length + page.entries.length <= this.windowMessages
        ? { ...page, entries: [...older.entries, ...page.entries], nextBefore: older.nextBefore }
        : { ...older, endOffset: before, more: true };
      if (older.entries.some(entry => entry.message && replyStart(entry.message) === reply.startKey)) return page;
    }
    return tail;
  }

  /**
   * The window cap for what is held now: `windowMessages`, stretched (up to
   * WINDOW_STRETCH_MAX times) while those messages render shorter than
   * WINDOW_TARGET_SCREENS screens. In a tool-heavy chat 400 messages fold into
   * a few "Worked for" rows, about 1,300-4,300 px, so the far end the cap shed
   * was the end the reader was looking at: a page loaded at one end removed
   * the rows on screen at the other, and the view jumped by whole screens
   * (measured 1,452 to 310 to 4,237 px on one flick). Folded rows are not
   * mounted, so the stretch costs message data, not DOM; a prose chat renders
   * tall long before 400 messages and keeps the plain cap.
   */
  private windowCap(): number {
    const base = this.windowMessages;
    const metrics = this.viewportMetrics?.();
    const held = this.store.getState().messages.length;
    if (!metrics || held === 0 || metrics.clientHeight <= 0 || metrics.scrollHeight <= 0) return base;
    const wanted = Math.ceil((WINDOW_TARGET_SCREENS * metrics.clientHeight * held) / metrics.scrollHeight);
    return Math.min(base * WINDOW_STRETCH_MAX, Math.max(base, wanted));
  }

  /**
   * Shed the end the reader is furthest from. `keepOldest`: `loadEarlier` is
   * paging BACKWARD. Even when a tool-heavy transcript has not overflowed
   * `clientHeight` yet (so `scrollTop === 0` still reports `atBottom`), it MUST
   * shed the bottom rather than the page it just fetched.
   */
  private enforceWindow(keepOldest = false): void {
    this.shedOver(!keepOldest && (this.atBottom || this.lowerHalf) && !this.activeRevealWindow() ? "newest" : "oldest");
  }
  /** What is on the screen stays, whatever the cap: the longest turns fold into less than a screen even at its widest. */
  private shedOver(keep: "newest" | "oldest"): void {
    const max = this.windowCap();
    if (this.store.getState().messages.length <= max) return;
    const seen = this.viewportMetrics?.()?.onScreen();
    // The reply being written stands under the last saved row, and goes out of sight with it.
    if (keep === "oldest" && seen?.atEnd) return;
    this.store.getState().apply({ type: "window", max, keep, spare: keep === "newest" ? seen?.first : seen?.last });
  }

  /** Warm the next backward read without moving the cursor, evicting rows or
   * mounting offscreen markdown. A failure leaves the real scroll free to retry. */
  prefetchEarlier(): void {
    const path = this.chat.path;
    const { historyCursor: cursor } = this.store.getState();
    if (!path || cursor === null || this.earlierInFlight || this.earlierPrefetch || this.activeRevealWindow()) return;
    // A speculative read must not change the active model, even if a late
    // response names the same cursor as a replacement branch. Only reuse
    // its entries. Authoritative tail and live updates own configuration.
    const page = this.fetchHistory(path, { before: cursor, id: this.store.getState().transcript.lines[0]?.id, limit: this.earlierLimit }).catch(() => null);
    this.earlierPrefetch = { path, generation: this.chat.generation, cursor, page };
  }

  /**
   * Load the page above the current transcript. `historyCursor` is the byte
   * offset of the oldest line we hold; the daemon returns the entries that end
   * strictly before it, so pages never overlap and never skip
   * (src/sessions/jsonl.rs:628-639). A window replaced while the page was on
   * its way does not start there, and the record then leaves the page out.
   */
  async loadEarlier(): Promise<boolean> {
    const sessionPath = this.chat.path;
    const cursor = this.store.getState().historyCursor;
    if (!sessionPath || cursor === null || this.earlierInFlight) return true;
    const reveal = this.revealWindow;
    // Auto-prefetch must not move the freshly revealed span during paint/scroll.
    if (reveal && this.activeRevealWindow() && this.store.getState().messages.some((message) => message.sourceEntryId === reveal.entryId)) return true;
    const gen = this.chat.generation;
    this.earlierInFlight = true;
    let finish!: () => void;
    this.earlierFinished = new Promise<void>((resolve) => { finish = resolve; });
    this.store.getState().setLoadingEarlier(true);
    let ok = true;
    try {
      const warm = this.earlierPrefetch;
      this.earlierPrefetch = null;
      const oldest = this.store.getState().transcript.lines[0]?.id;
      const cached = warm && warm.path === sessionPath && warm.generation === gen && warm.cursor === cursor
        ? await warm.page : null;
      if (!this.chat.isCurrent(gen, sessionPath) || this.store.getState().historyCursor !== cursor) return true;
      const page = cached ?? await this.fetchHistory(sessionPath, {
        before: cursor, id: oldest,
        // An explicit jump has a known destination. Do not make a 1,500-tool
        // conversation pay a round trip for each folded row on the way there.
        limit: this.activeRevealWindow() ? Math.min(HISTORY_MAX_PAGE, this.windowMessages) : this.earlierLimit,
      });
      if (!this.chat.isCurrent(gen, sessionPath)) return true;
      if (page.lost) return await this.seedTail();
      const before = this.store.getState().messages;
      if (!this.takePage(page.entries ?? [], { from: normalizeOffset(page.nextBefore), to: cursor, before: oldest ?? null },
        { older: true, configured: page.sessionModel !== undefined })) return true;
      if (!cached) this.owner.adoptHistoryConfiguration(page);
      // A page is a fixed number of ENTRIES, and a tool-heavy conversation is
      // mostly tool entries that fold into one collapsed run: on a real 2,586
      // entry session a page added a single row. Widen the next page while pages
      // keep coming back thin, so auto-loading reaches readable history in a few
      // requests instead of dozens; reset as soon as a page is substantial.
      // Count what the reader would SEE: user turns and replies with prose. Tool
      // and thinking turns fold into one collapsed run, so counting them made a
      // page of 50 tool calls look substantial.
      const { messages } = this.store.getState();
      const visible = messages.slice(0, messages.length - before.length)
        .filter((m) => m.role === "user" || m.parts.some((p) => p.kind === "text" || p.kind === "async-notify") || (m.parts.length === 0 && m.text !== "")).length;
      this.earlierLimit = visible < EARLIER_THIN_PAGE ? Math.min(this.earlierLimit * 2, HISTORY_MAX_PAGE) : HISTORY_PAGE;
      this.enforceWindow(true);
      // When the initial 20-entry tail folded into a thin screenful (<12 rows,
      // e.g. tool-heavy sessions where 20 entries = 1–3 collapsed rows), save
      // the wider window so reopening paints a full screenful at once instead
      // of re-chaining 4 backward history pages from 1 collapsed row.
      if (before.length < 12 && this.awaitsNewest()) this.persistCurrentTail(sessionPath);
    } catch (error) {
      ok = false;
      if (this.chat.isCurrent(gen, sessionPath))
        this.store.getState().setError(errorMessage(error, "Could not load earlier messages"));
    } finally {
      if (this.chat.isCurrent(gen, sessionPath)) {
        this.earlierInFlight = false;
        this.store.getState().setLoadingEarlier(false);
      }
      finish();
    }
    return ok;
  }

  /** Timeline text is a preview, and the selected turn may be on another
   * branch. Read just that entry without moving the chat's viewport or leaf.
   * A rewritten file invalidates the offset, never substitute a nearby turn. */
  async readEditablePrompt(sessionPath: string, entryId: string, endOffset: number | null): Promise<UiMessage | null> {
    const generation = this.chat.generation;
    if (!entryId.trim() || !this.chat.isCurrent(generation, sessionPath)) return null;
    const loaded = this.store.getState().messages.find(row => row.sourceEntryId === entryId && row.role === "user");
    if (loaded) return loaded;
    if (endOffset == null || !Number.isSafeInteger(endOffset) || endOffset <= 0) return null;
    const { entries } = await this.fetchHistory(sessionPath, { before: endOffset, limit: 1 });
    const [entry] = entries;
    if (!this.chat.isCurrent(generation, sessionPath) || entry?.id !== entryId || entry.type !== "message" || entry.message?.role !== "user") return null;
    return entryToUiMessage(entry, 0);
  }

  /**
   * Load history until the transcript holds `entryId`: a Timeline tap on a
   * turn older than the loaded window used to search the DOM and do nothing.
   * Returns to the live edge first when the window stops short of it, then
   * pages back, bounded by REVEAL_MAX_PAGES. "off-branch" as soon as the turn is known to sit on a
   * branch the chat does not show (the branch filter dropped it);
   * "unreachable" when it stays out of reach otherwise.
   */
  async revealEntry(entryId: string, shouldApply: () => boolean = () => true): Promise<RevealResult> {
    const sessionPath = this.chat.path;
    if (!sessionPath || !shouldApply()) return "unreachable";
    // A warm tail can render before the new visit has its history cursor.
    // Paging from that provisional window would declare older entries lost.
    const opening = this.openingPage();
    if (opening && !opening.settled) {
      await opening.ready;
      if (!this.chat.isCurrent(opening.generation, sessionPath) || !shouldApply()) return "unreachable";
    }
    const reveal = {
      entryId, sessionPath, generation: this.chat.generation, shouldApply,
    };
    this.revealWindow = reveal;
    const current = () => this.revealWindow === reveal && this.activeRevealWindow();
    const settled = (): RevealResult | null => {
      if (!current()) return "unreachable";
      return this.store.getState().messages.some((m) => m.sourceEntryId === entryId)
        ? "revealed" : this.store.getState().transcript.abandoned.has(entryId) ? "off-branch" : null;
    };
    let result: RevealResult = "unreachable";
    try {
      let known = settled();
      if (known) return (result = known);
      const stopsShort = () => this.store.getState().evictedBottom > 0;
      if (stopsShort()) await this.seedTail(false, () => current() && stopsShort());
      if (!current()) return result;
      if (this.earlierInFlight) {
        if (!this.earlierFinished) return result;
        await this.earlierFinished;
      }
      for (let page = 0; page < REVEAL_MAX_PAGES; page++) {
        if ((known = settled())) return (result = known);
        if (this.earlierInFlight) return result;
        if (this.store.getState().historyCursor === null || !(await this.loadEarlier())) return result;
      }
      return (result = settled() ?? "unreachable");
    } finally {
      // A successful reveal must survive React's paint and the scroll settle.
      // Its caller releases the pin; failure cannot leave a viewport override.
      if (result !== "revealed") this.releaseRevealedEntry(entryId, shouldApply);
    }
  }

  /** End a reveal's paint/scroll handoff without releasing a newer same-id jump. */
  releaseRevealedEntry(entryId: string, shouldApply?: () => boolean): void {
    const reveal = this.revealWindow;
    if (!reveal || reveal.entryId !== entryId || (shouldApply && reveal.shouldApply !== shouldApply)) return;
    this.revealWindow = null;
    if (this.chat.isCurrent(reveal.generation, reveal.sessionPath)) this.enforceWindow();
  }

  /**
   * Jump to the newest rows when the window stops short of them. Where the span
   * in between was never read or was let go, the tail of the file is held alone.
   * Returns false when nothing is missing there and the caller should just scroll.
   */
  async jumpToLatest(shouldApply: () => boolean = () => true): Promise<boolean> {
    const stopsShort = () => this.store.getState().evictedBottom > 0;
    if (!stopsShort()) return false;
    // The reader has left the turn a Timeline tap went to.
    this.revealWindow = null;
    // The newest rows can be read another way while this page is on its way, and go further than it does.
    return this.seedTail(false, () => shouldApply() && stopsShort());
  }

  /** Hold the tail of the file: `alone`, or with the rows held next to it, as long as none of them were let go. */
  async seedTail(alone = true, shouldApply: () => boolean = () => true): Promise<boolean> {
    const sessionPath = this.chat.path;
    if (!sessionPath) return false;
    const gen = this.chat.generation;
    track("history", { read: "latest" });
    const { heard } = this.store.getState().transcript;
    try {
      const page = await this.fetchHistory(sessionPath, { limit: HISTORY_PAGE });
      if (!this.chat.isCurrent(gen, sessionPath) || !shouldApply()) return false;
      // Every line heard of by then was in the file. One that ends before it has got shorter: what was heard says nothing
      // now, and the rows held would wait for ever for the rest.
      const isShorter = (normalizeOffset(page.endOffset) ?? 0) < heard;
      if (isShorter) this.store.getState().apply({ type: "adrift" });
      if (alone || isShorter || this.store.getState().transcript.below > 0 || !this.takeTail(page)) this.takeTail(page, true);
      this.store.getState().setError(null);
      this.onRead();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read on below the window by cursor, as the reader nears its end: the
   * mirror of `loadEarlier`. Scrolling down through a long chat slides the
   * window the way scrolling up does. Reseeding from the tail instead swapped
   * every row under the reader, which read as the bottom loading in again.
   * Returns false when the read failed or was superseded.
   */
  async loadLater(): Promise<boolean> {
    const sessionPath = this.chat.path;
    if (!sessionPath) return false;
    // One read at a time; the one running will report the next cursor.
    if (this.store.getState().evictedBottom === 0 || this.laterInFlight || this.activeRevealWindow()) return true;
    const { lines, gap } = this.store.getState().transcript;
    const cursor = this.store.getState().evictedBottomAfter!;
    const gen = this.chat.generation;
    this.laterInFlight = true;
    track("history", { read: "later", dropped: this.store.getState().evictedBottom });
    try {
      const after = lines[gap < 0 ? lines.length - 1 : gap - 1]?.id;
      const page = await this.fetchHistory(sessionPath, { after: cursor, id: after });
      if (!this.chat.isCurrent(gen, sessionPath)) return false;
      if (page.lost) return await this.seedTail();
      const end = normalizeOffset(page.endOffset);
      return end !== null && this.takePage(page.entries ?? [], { from: page.from ?? cursor, to: end, after, more: page.more }, { later: true });
    } catch (error) {
      if (this.chat.isCurrent(gen, sessionPath))
        this.store.getState().setError(errorMessage(error, "Could not load newer messages"));
      return false;
    } finally {
      if (this.chat.isCurrent(gen, sessionPath)) this.laterInFlight = false;
    }
  }

  async fetchHistory(
    path: string,
    // `id`: the entry the cursor stands at, so the daemon can tell when a rewrite of the file has moved it.
    cursor: { before?: number; after?: number; id?: string; limit?: number; feedback?: boolean },
    recovery?: AbortSignal,
  ): Promise<OmpHistoryPage> {
    const params = new URLSearchParams({ session: path });
    if (cursor.feedback) params.set("feedback", "true");
    if (cursor.id !== undefined) params.set("id", cursor.id);
    if (cursor.after !== undefined) params.set("after", String(cursor.after));
    else {
      if (cursor.before !== undefined) params.set("before", String(cursor.before));
      else params.set("fill", "true");
      params.set("limit", String(Math.min(cursor.limit ?? HISTORY_PAGE, HISTORY_MAX_PAGE)));
    }
    const ingressSequence = this.state.nextStateIngressSequence(), askedAt = Date.now();
    const signal = recovery ? AbortSignal.any([this.historyAbort.signal, recovery]) : this.historyAbort.signal;
    const data = await this.http.request<HistoryResponse>(`/api/history?${params}`, { signal });
    // A cancelled body can still finish decoding. It must not change the clock or the owner.
    signal.throwIfAborted();
    this.state.measureClock(data.at, askedAt);
    const page: OmpHistoryPage = {
      entries: Array.isArray(data.entries) ? data.entries : [],
      endOffset: data.endOffset,
      nextBefore: data.nextBefore,
      more: data.more,
      from: typeof data.from === "number" ? data.from : undefined,
      // A daemon that does not know `id` answers a cursor past the end of a shortened file with the end.
      lost: data.lost === true || cursor.after !== undefined && typeof data.endOffset === "number" && data.endOffset < cursor.after && data.from === undefined,
      running: data.running,
      now: data.now,
      at: data.at,
      sessionState: isJsonObject(data.sessionState) ? data.sessionState as OmpHistoryPage["sessionState"] : undefined,
      extensionFeedback: isJsonObject(data.extensionFeedback) ? data.extensionFeedback : undefined,
      extensionDialogs: isJsonObject(data.extensionDialogs) ? data.extensionDialogs : undefined,
      sessionModel: isJsonObject(data.sessionModel) ? data.sessionModel : undefined,
      sessionModelPending: data.sessionModelPending === true,
    };
    this.state.reconcileSessionState(path, page, ingressSequence);
    return page;
  }

  persistCurrentTail(sessionPath: string): void {
    const { transcript, replyOffer } = this.store.getState();
    const tail = tailOf(transcript, replyOffer?.id ?? null);
    if (!tail) return;
    const markers = timelineMarkers(tail.messages[0]?.createdAt?.getTime() ?? 0);
    void saveTail(sessionPath, tail.messages, this.cacheNamespace, this.store.getState().contextBoundary, markers.length > 0 ? { ...tail.place, markers } : tail.place);
  }

  /** Take the newest page of the file. `alone` drops everything else held of it. */
  takeTail(page: OmpHistoryPage, alone = false): boolean {
    this.earlierPrefetch = null;
    this.owner.adoptHistoryConfiguration(page);
    const { lines, to } = this.store.getState().transcript, from = normalizeOffset(page.nextBefore);
    // Nobody has read the lines between, and one of them can have turned plan mode on or off.
    const isPlanUnknown = alone && lines.length > 0 && from !== null && from > to;
    if (isPlanUnknown) {
      this.owner.forgetPlan();
    }
    const joined = this.takePage(page.entries ?? [], { from, to: normalizeOffset(page.endOffset) ?? 0, more: page.more },
      { tail: true, alone, configured: page.sessionModel !== undefined });
    if (isPlanUnknown && this.chat.path && this.store.getState().planMode === null) void this.owner.seedQueuedMessages(this.chat.generation, this.chat.path);
    return joined;
  }

  /**
   * Take one stretch of the session file: its rows into the record, and what
   * its entries say of the model, plan, context and agents to where each is
   * kept. False when it does not touch the held run. A newer page then still
   * tells what holds now, and a catch-up reads what lies between.
   */
  takePage(
    entries: readonly OmpEntry[], range: Omit<TranscriptPage, "lines">,
    { tail = false, alone = false, older = false, later = false, configured = false }:
      { tail?: boolean; alone?: boolean; older?: boolean; later?: boolean; configured?: boolean } = {},
  ): boolean {
    const { leaf } = this.store.getState().transcript;
    const drawn = entriesToTranscript(entries);
    this.store.getState().apply({ type: "page", page: pageOf(entries, drawn, range), alone, clockShift: this.state.clockShift, ...this.sends.waitingSends() });
    if (!range.isNews) this.store.getState().setAwaitsComputer(false);
    const held = this.store.getState().transcript;
    const known = entries.findLast((entry) => entry.id)?.id;
    const joined = alone || (known === undefined ? held.to >= range.to : held.lines.some((line) => line.id === known));
    if (older && !joined) return false;
    // A bounded page can omit model_usage.activeLeafId's target and retain an
    // abandoned tail. Its receipts cannot override whole-file branch metadata.
    const kept = joined ? entries.filter((entry) => !entry.id || !held.abandoned.has(entry.id)) : filterAbandoned(entries).kept;
    this.owner.adoptSessionModelEntries(kept, older, configured);
    this.owner.adoptPlanEntries(kept, older, older || tail ? range.from === null : undefined);
    this.owner.adoptContextBoundary(kept);
    addMarkers(this.store, collectMarkers(kept));
    if (drawn.settledAgents.length > 0) this.store.getState().settleAgents(drawn.settledAgents);
    if (older) return true;
    if (entries.length > 0) this.store.getState().clearPartialLine();
    // A terminal `/todo` edit has no native event in omp 19.1. Read the
    // writer again rather than letting a replayed board override its state.
    const todoEdit = tail ? undefined : kept.findLast((entry) => entry.type === "custom" && entry.customType === "user_todo_edit");
    if (todoEdit?.id) this.owner.noteTodoEdit(todoEdit.id);
    // A page read on the way down goes in at the end the reader is heading for.
    // Shed by where they were a moment ago, it was dropped as it arrived.
    if (later) this.shedOver("newest");
    else this.enforceWindow();
    // The conversation went on from an earlier point (TUI `/tree`, phone "Go
    // here"). The rows it left are gone already; what they said of the model,
    // plan and context has to be read again.
    if (joined && leaf !== null && held.abandoned.has(leaf)) this.onBranchLeft();
    return joined;
  }
}
