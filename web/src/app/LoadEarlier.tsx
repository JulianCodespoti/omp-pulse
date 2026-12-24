import { useCallback, useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";
import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { getPerformance } from "@/platform/performance";

import { Spinner } from "@/components/ui/spinner";
import { useNavigationOwnership } from "@/components/ai-elements/navigation-ownership";

/** How far above the viewport the next page starts loading, in CSS pixels (~1.3 phone screenfuls). */
const PRELOAD_PX = 1200;
/** Opening needs room for a swipe. Only a reader moving up needs the larger preload margin. */
const FILL_PX = 120;
/**
 * Pages fetched back to back on a single touch/wheel gesture once there is
 * room for a swipe (`MAX_UNATTENDED_PAGES = 4`), plus a higher safety ceiling
 * (`MAX_FILL_PAGES = 20`) while a tool-heavy session has NOT even that much yet,
 * so the reader is never left stranded at `scrollTop === 0` with an
 * unscrollable screen!
 */
const MAX_UNATTENDED_PAGES = 4;
const MAX_FILL_PAGES = 20;
/** Treated as "pinned to the newest message". */
const BOTTOM_EPSILON_PX = 8;
/** How long a freshly opened thread has to lay out before it can arm without reaching the bottom. */
const SETTLE_MS = 1_200;
/** The loading and offline pills show only this close to the top; further up the reader cannot see them. */
const NEAR_TOP_PX = 160;

/** There is enough above the newest message for a swipe. */
const hasRoom = (root: HTMLElement): boolean => root.scrollHeight > root.clientHeight + FILL_PX;

/**
 * Scroll-up pagination for the transcript. It is automatic: the reader never
 * presses anything, and the only visible state is "Loading earlier messages".
 *
 * Five things make this correct rather than merely functional:
 *
 * 1. A SENTINEL, NOT A SCROLL LISTENER. The loader watches a one-pixel element
 *    at the top of the thread with an IntersectionObserver. A scroll listener
 *    never fires when the thread does not overflow the viewport, and in a
 *    tool-heavy conversation the newest page is often a single collapsed run
 *    that fits on one screen: the reader sat on a dead "Load earlier" button
 *    with nothing to scroll. The observer reports the sentinel as visible
 *    right away, so pages keep arriving until the thread fills the screen and
 *    the sentinel is far enough above to stop.
 *
 * 2. IT CHAINS BY RE-OBSERVING. An IntersectionObserver only reports changes,
 *    so after each page the effect re-runs (it depends on `loading` and the
 *    row count) and observes again; a still-visible sentinel fires again.
 *    So it does when what is drawn gets shorter with no page: how tall the
 *    thread is can only be asked once its rows have been laid out, and anything
 *    from a folded turn to a smaller picture changes the answer later.
 *
 * 3. ANCHORING IS NOT THIS FILE'S JOB. A page prepended above the view pushes the
 *    content down by its height, which would read as the conversation leaping
 *    away. The viewport keeps the reader's place itself, in the frame the page
 *    lands in, from the one block it measures (`settle` in transcript-viewport.tsx),
 *    so a page lands under the reader's finger whatever the row count does. This
 *    file used to snapshot the first row in the commit that grew the row count,
 *    which missed the page that arrives together with a bottom trim (the window
 *    is capped, so the count stays the same): from the ninth page of a long chat
 *    each one moved the reader a whole page. Before that it recorded the offset
 *    when the fetch STARTED and re-asserted it for 24 frames, pulling a reader
 *    who kept scrolling up back DOWN by 236-964 px.
 *
 * 4. PAUSED, NOT HIDDEN. Offline the loader requests nothing but says so near
 *    the top, instead of leaving a silent dead end.
 *
 * 5. NEVER AGAINST THE READER'S HEADING. A page loaded here can push the newest
 *    rows out of the bounded window, and LoadLater loads them back, which pushes
 *    the oldest out again. In a tool-heavy chat 400 messages collapse into a few
 *    "Worked for" rows, about 1,300-4,300 px, so both sentinels sat inside their
 *    preload distances at once and the two loaders traded pages for seconds
 *    after one flick: rows unmounted and remounted under the finger, the view
 *    snapped to the top, images reloaded. Measured on a 4,680-entry session: one
 *    scroll-up made ~30 reads while the window swung between 364 and 466
 *    messages. So this loader pages only while the reader heads up (or has not
 *    moved yet, which is the opening fill), LoadLater only while they head down,
 *    and neither can undo the other.
 *
 * A failed page stops the chain and offers one retry; it never loops on errors.
 */
export function LoadEarlier({
  hasEarlier,
  connected,
  paused,
  loading,
  revealed = true,
  messageCount,
  onLoadEarlier,
  onPrefetchEarlier,
}: {
  hasEarlier: boolean;
  connected: boolean;
  /** The computer is unreachable: nothing is requested, and the top says why. */
  paused: boolean;
  loading: boolean;
  /** Whether `OpenReveal` has revealed the transcript (keeps pills hidden during initial settle). */
  revealed?: boolean;
  messageCount: number;
  /** Resolves false when the page could not be loaded. */
  onLoadEarlier: () => Promise<boolean> | void;
  /** Fetch only. A normal heading/sentinel request consumes it. */
  onPrefetchEarlier: () => void;
}) {
  const viewport = useTranscriptViewport();
  const { scrollRef, heading, onHeading } = viewport;
  const { active: navigating, isActive: navigationActive } = useNavigationOwnership();
  const sentinel = useRef<HTMLDivElement>(null);
  const unattended = useRef(0);
  const [failed, setFailed] = useState(false);
  // A page lost with the connection is worth another try once it is back. Left failed, a chat whose first
  // page held no row of the conversation stayed empty until somebody tapped retry.
  useEffect(() => {
    if (connected) setFailed(false);
  }, [connected]);
  /** Any page requested on this thread yet (sentinel, idle prefetch). */
  const requestedAny = useRef(false);

  /** Counts requests, so a heading flip can tell whether its gesture already paged. */
  const requests = useRef(0);
  const request = useCallback(() => {
    const element = scrollRef.current;
    if (!element || loading || paused || !hasEarlier || navigationActive()) return;
    requests.current += 1;
    requestedAny.current = true;
    unattended.current += 1;
    const markFailed = () => {
      // Latest may have taken over while the request waited. Its false result
      // must not put a stale retry notice over the new tail.
      if (navigationActive()) return;
      setFailed(true);
    };
    void Promise.resolve(onLoadEarlier()).then(
      (ok) => { if (ok === false) markFailed(); },
      markFailed,
    );
  }, [hasEarlier, loading, paused, onLoadEarlier, scrollRef, navigationActive]);

  // ARMING. On open the scroller is briefly at scrollTop 0 while the thread is
  // still being laid out and pinned to the newest message, so the sentinel
  // reads as visible and a naive loader fires at once: a page prepended there
  // moved the reader off the newest message (measured: scrollTop 1299 of 13406
  // right after open). It arms only once the thread has been AT THE BOTTOM (a
  // thread that does not overflow is trivially at the bottom, which is exactly
  // the case a scroll listener cannot serve) or the reader has touched it
  // (a restored scroll position or a jump from search never reaches the bottom).
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const atBottom = () => element.scrollHeight - element.clientHeight - element.scrollTop <= BOTTOM_EPSILON_PX;
    const arm = () => { if (atBottom()) setArmed(true); };
    // A gesture means someone is reading: refill the page budget, allow a retry,
    // and arm even if the bottom was never reached. An upward wheel pages here;
    // a touch has not moved yet, so it pages from the heading listener below
    // once its drag shows a direction (rule 5).
    const onGesture = (event: Event) => {
      unattended.current = 0;
      setFailed(false);
      setArmed(true);
      if (event.type === "wheel" && (event as WheelEvent).deltaY < 0 && element.scrollTop <= PRELOAD_PX) request();
    };
    element.addEventListener("scroll", arm, { passive: true });
    element.addEventListener("touchstart", onGesture, { passive: true });
    element.addEventListener("wheel", onGesture, { passive: true });
    // A first page can hold no row of the conversation, only turns a tree move left behind.
    const loaded = messageCount > 0 || hasEarlier;
    // Asked after each layout. An effect and an animation frame both come before the first one, when a row that was never drawn
    // has a guessed height: a page of folded steps read 1,488 px there and was 844, the whole of the screen. That was "not at
    // the bottom", nothing had to scroll to say otherwise, and the chat stood behind its curtain until the 800 ms were up, with
    // one screen of steps and no page above it.
    const drawn = new ResizeObserver(arm);
    if (loaded && element.firstElementChild) drawn.observe(element.firstElementChild);
    // A thread opened away from the bottom (a jump from search, a restored
    // position) never pins there. Once it has had time to lay out and settle,
    // arm anyway: the opening race this guards against lasts a few frames.
    const settle = loaded ? window.setTimeout(() => setArmed(true), SETTLE_MS) : undefined;
    return () => {
      drawn.disconnect();
      if (settle !== undefined) window.clearTimeout(settle);
      element.removeEventListener("scroll", arm);
      element.removeEventListener("touchstart", onGesture);
      element.removeEventListener("wheel", onGesture);
    };
  }, [hasEarlier, messageCount, request, scrollRef]);

  // A drag heading up near the top, or a reader turning upward: the sentinel
  // may already be inside its preload distance, and an IntersectionObserver
  // reports only changes, so it would not fire again on its own. Checked a
  // tick later, and only if nothing paged meanwhile: a wheel flips the heading
  // and is itself a gesture that pages, and one gesture is one page.
  useEffect(() => {
    let timer: number | undefined;
    const off = onHeading((next) => {
      if (next !== "up") return;
      const seen = requests.current;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const element = scrollRef.current;
        if (requests.current === seen && element && armed && !failed && element.scrollTop <= PRELOAD_PX) request();
      }, 0);
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [armed, failed, onHeading, request, scrollRef]);

  // An idle callback is permission to start a read, not to mount fifty rows
  // when it returns. On a long first page those rows are several screens out
  // of sight. A page too short for a swipe is the sentinel's: it asks for the
  // next one, and takes this read if it has begun.
  useEffect(() => {
    if (!getPerformance().profile.prefetchEarlier || requestedAny.current || !armed || !hasEarlier || paused || loading || failed || navigating) return;
    const run = () => {
      if (requestedAny.current || navigationActive()) return;
      requestedAny.current = true;
      onPrefetchEarlier();
    };
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const handle = w.requestIdleCallback(run, { timeout: 1_000 });
      return () => w.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(run, 200);
    return () => window.clearTimeout(timer);
  }, [armed, failed, hasEarlier, loading, navigating, navigationActive, onPrefetchEarlier, paused]);

  useEffect(() => {
    const root = scrollRef.current;
    const node = sentinel.current;
    if (!root || !node || !armed || !hasEarlier || paused || loading || failed || navigating) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        // How tall the thread is, is asked in here and not in the effect: there the rows are not laid out yet (see ARMING).
        const full = hasRoom(root);
        // At the bottom of a full screen the sentinel is still within PRELOAD_PX, and would chain dozens of pages on open.
        if (viewport.isFollowing() && full) return;
        // Turns a tree move left behind show nothing, however many pages they fill: read on to the conversation.
        if (messageCount > 0 && unattended.current >= (full ? MAX_UNATTENDED_PAGES : MAX_FILL_PAGES)) return;
        // With no row on the screen there is nothing to head down through.
        if (heading() === "down" && messageCount > 0) return;
        request();
      },
      { root, rootMargin: `${PRELOAD_PX}px 0px 0px 0px` },
    );
    observer.observe(node);
    // A thread that had room when the sentinel was reported, and has none any more.
    const drawn = new ResizeObserver(() => {
      if (hasRoom(root)) return;
      observer.disconnect();
      observer.observe(node);
    });
    drawn.observe(root);
    if (root.firstElementChild) drawn.observe(root.firstElementChild);
    return () => {
      drawn.disconnect();
      observer.disconnect();
    };
    // messageCount: re-observe after the rows change so a still-visible
    // sentinel reports again (an observer only reports transitions).
  }, [armed, failed, hasEarlier, loading, messageCount, paused, request, scrollRef, navigating, viewport]);

  // Within the pill distance of the top: a page loading far above the view is silent.
  const [nearTop, setNearTop] = useState(false);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const update = () => setNearTop(element.scrollTop <= NEAR_TOP_PX);
    update();
    element.addEventListener("scroll", update, { passive: true });
    return () => element.removeEventListener("scroll", update);
  }, [messageCount, scrollRef]);

  const pill = "absolute left-1/2 top-2 z-raised -translate-x-1/2 whitespace-nowrap rounded-full border border-hairline bg-surface-1 px-3 py-1.5 text-meta text-muted-foreground shadow-[var(--shadow-float)]";
  // Zero-height host: the spinner and the retry pill float over the top edge
  // instead of pushing the thread down, so loading never shifts what is read.
  return (
    <>
      {hasEarlier ? (
        <div className="relative h-0 w-full">
          {/* The observed edge: at the very top of the thread. Kept while loading so
              the element (and its observer) stays stable. */}
          <div ref={sentinel} aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px" />
          {paused ? (
            nearTop ? (
              <span role="status" className={cn(pill, "inline-flex items-center")}>
                Earlier messages load when you’re back online
              </span>
            ) : null
          ) : loading ? (
            revealed && nearTop && !viewport.following ? (
              <span role="status" className={cn(pill, "inline-flex items-center gap-2")}>
                <Spinner size={14} label={null} />
                Loading earlier messages…
              </span>
            ) : null
          ) : failed ? (
            <button
              className={cn(pill, "after:absolute after:inset-x-0 after:-inset-y-[9px] after:content-[''] press-bounce")}
              onClick={() => {
                setFailed(false);
                unattended.current = 0;
              }}
              type="button"
            >
              Couldn’t load earlier messages. Tap to retry.
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
