import { createContext, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";

import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { isMarkdownLoaded, markdownReady } from "@/components/markdown";
import { cn } from "@/lib/utils";

/**
 * The opening curtain changes once per visit. Lifting it used to synchronously render the composer, header, all the timeline
 * wrappers and the drawers again before the browser could paint. Only consumers of the reveal state need to update.
 */
export const Opening = createContext({ revealed: false, fade: false, onReveal: (_options?: { fade: boolean }) => { } });

/**
 * The scroller of a chat that is not shown yet. A finger on it scrolls, and goes on scrolling once the chat is there, but it is
 * on nothing in particular: a tap opened a fold nobody could see, and the chat appeared at that and not at its newest message.
 */
export const CURTAINED = "opacity-0 *:pointer-events-none";
export const OPENING_FADE = "transition-opacity duration-[120ms] ease-[var(--ease-smooth)] motion-reduce:transition-none";

/** The longest a chat stays hidden behind its opening once its rows are here: a slow open shows what it has. */
export const REVEAL_MAX_MS = 800;
/**
 * Settled paragraphs and a rendered live reply can show at commit. Any open
 * still assembling past ~120 ms (cold Tailscale open or tool-heavy multi-page
 * fill) immediately shows the full-height 4-turn skeleton until geometry settles.
 */
const SKELETON_AFTER_MS = 120;
const PINNED_PX = 16;

/**
 * Hides a chat's transcript until its newest screenful is ready and its layout
 * geometry has stopped shifting, then shows it at once (or crossfades over
 * 120 ms when the skeleton was shown), so an opened chat is never seen being
 * assembled (plain text swapped for rich markdown, composer/chip resizes, rows
 * arriving, or the view travelling to the end).
 *
 * Settled paragraphs and a warm, live transcript can be pinned at commit.
 * Otherwise wait until the rows have arrived, however long that takes (the
 * outline says a chat is coming), then until the markdown layer is loaded,
 * the view is at the end and `scrollHeight`/`clientHeight` match across two consecutive
 * frames, or REVEAL_MAX_MS later whatever is missing.
 */
export function OpenReveal({
  rowsReady,
  restoring = false,
  restored = false,
  plainRows = 0,
  liveReply = false,
  hasEarlier = false,
  revealed,
  onReveal,
}: {
  /** The history read has answered: rows exist, or the chat is known to be empty. */
  rowsReady: boolean;
  /** ReadingPosition owns the timeout until the requested entry lands. */
  restoring?: boolean;
  /** The viewport has laid out the interrupted line at its saved offset, not merely found the entry. */
  restored?: boolean;
  /** Number of single text rows on a settled visit. Zero for mixed content. */
  plainRows?: number;
  /** The opening bundle has brought back the reply in progress, not just the saved rows above it. */
  liveReply?: boolean;
  /** Older pages can be read, and are, until the screen is full. */
  hasEarlier?: boolean;
  revealed: boolean;
  onReveal: (options?: { fade: boolean }) => void;
}): JSX.Element | null {
  const viewport = useTranscriptViewport();
  const [markdown, setMarkdown] = useState(isMarkdownLoaded);
  const [skeleton, setSkeleton] = useState(false);
  const skeletonShownRef = useRef(false);
  const outline = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (revealed || !rowsReady || restoring || skeletonShownRef.current || !viewport.isFollowing()) return;
    // A stream can add a line every frame. Waiting for its height to stop
    // changing hid an already rendered answer behind a blank screen. Once
    // its renderer is ready, the viewport follows it before the first paint
    // just as it does for every subsequent token.
    const live = liveReply && isMarkdownLoaded();
    if (!plainRows && !live) return;
    const el = viewport.scrollRef.current;
    if (!el || !el.clientHeight) return;
    const filled = el.scrollHeight > el.clientHeight + 4;
    if (live && (filled || !hasEarlier) && !el.querySelector("[data-markdown-pending]")) {
      onReveal({ fade: false });
    } else if (plainRows && filled && el.querySelectorAll("[data-static-paragraph]").length === plainRows) {
      // A text part alone could still be a diagram or an image.
      onReveal({ fade: false });
    }
  }, [revealed, plainRows, liveReply, hasEarlier, rowsReady, restoring, viewport, onReveal]);

  useLayoutEffect(() => {
    // A reply arriving below the reader can change scrollHeight every frame.
    // Once the viewport has put the line back, that height says nothing
    // about its position. Waiting for it to settle left the screen blank.
    if (revealed || restoring || !restored || !rowsReady || !markdown || skeletonShownRef.current || viewport.isFollowing()) return;
    const el = viewport.scrollRef.current;
    if (!el?.clientHeight || (hasEarlier && el.scrollHeight <= el.clientHeight + 4)) return;
    onReveal({ fade: false });
  }, [revealed, restoring, restored, rowsReady, markdown, viewport, hasEarlier, onReveal]);

  useEffect(() => {
    if (revealed) return;
    skeletonShownRef.current = false;
    let live = true;
    if (!markdown) void markdownReady().then(() => { if (live) setMarkdown(true); });
    const skeletonTimer = window.setTimeout(() => {
      skeletonShownRef.current = true;
      setSkeleton(true);
    }, SKELETON_AFTER_MS);
    return () => {
      live = false;
      window.clearTimeout(skeletonTimer);
    };
  }, [revealed, onReveal]);

  useEffect(() => {
    // The ordinary 800ms cap must not show the tail for a frame (or several
    // seconds) before a long history read lands at the requested entry.
    if (revealed || restoring || !rowsReady) return;
    const cap = window.setTimeout(() => onReveal({ fade: skeletonShownRef.current }), REVEAL_MAX_MS);
    return () => window.clearTimeout(cap);
  }, [revealed, restoring, rowsReady, onReveal]);

  useEffect(() => {
    if (revealed || restoring || !rowsReady || !markdown) return;
    let lastGeometry = "";
    let stableFrames = 0;
    let frame = requestAnimationFrame(function check() {
      const el = viewport.scrollRef.current;
      const pinned = viewport.distanceFromBottom() <= PINNED_PX || !viewport.isFollowing();
      // Tool-heavy sessions fold 20 entries into 1–3 collapsed rows shorter
      // than the viewport while `LoadEarlier` immediately chains older pages.
      // Wait until the viewport has overflowed (or no older pages remain) so
      // the reader never sees the screen jump 3–4 times as pages fill it in.
      const screenFilled = !hasEarlier || !el || el.scrollHeight > el.clientHeight + 4;
      const geometry = el ? `${Math.round(el.scrollHeight)}:${Math.round(el.clientHeight)}` : "none";
      if (pinned && screenFilled && geometry === lastGeometry) {
        stableFrames += 1;
      } else {
        stableFrames = pinned && screenFilled ? 1 : 0;
        lastGeometry = geometry;
      }
      if (stableFrames >= 2) {
        onReveal({ fade: skeletonShownRef.current });
      } else {
        frame = requestAnimationFrame(check);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [revealed, restoring, rowsReady, hasEarlier, markdown, viewport, onReveal]);

  // Removing the outline on reveal left the first frame blank: the chat
  // was still transparent. Fade them together, then retire the outline.
  // With reduced motion there is no transition to wait for.
  useEffect(() => {
    if (!revealed || !skeleton) return;
    const fades = outline.current?.getAnimations?.() ?? [];
    let active = true;
    void Promise.allSettled(fades.map(fade => fade.finished)).then(() => {
      if (active) setSkeleton(false);
    });
    return () => { active = false; };
  }, [revealed, skeleton]);

  if (!skeleton) return null;
  return (
    <div
      ref={outline}
      aria-hidden
      data-testid="chat-opening-skeleton"
      className={cn(
        "pointer-events-none absolute inset-x-0 top-0 bottom-[calc(var(--composer-height,7rem)+1rem)] mx-auto flex w-full max-w-[48rem] flex-col justify-between overflow-hidden pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[calc(env(safe-area-inset-top)+4.5rem)]",
        revealed && ["opacity-0", OPENING_FADE],
      )}
    >
      <div className="flex flex-col gap-3">
        <span className="ml-auto h-9 w-3/5 rounded-xl bg-surface-2" />
        <span className="h-3.5 w-11/12 rounded-sm bg-surface-2" />
        <span className="h-3.5 w-3/4 rounded-sm bg-surface-2" />
        <span className="h-3.5 w-4/5 rounded-sm bg-surface-2" />
      </div>
      <div className="flex flex-col gap-3">
        <span className="ml-auto h-9 w-2/5 rounded-xl bg-surface-2" />
        <span className="h-3.5 w-5/6 rounded-sm bg-surface-2" />
        <span className="h-3.5 w-2/3 rounded-sm bg-surface-2" />
        <span className="h-3.5 w-3/4 rounded-sm bg-surface-2" />
      </div>
      <div className="flex flex-col gap-3">
        <span className="ml-auto h-9 w-7/12 rounded-xl bg-surface-2" />
        <span className="h-3.5 w-4/5 rounded-sm bg-surface-2" />
        <span className="h-3.5 w-3/5 rounded-sm bg-surface-2" />
      </div>
      <div className="flex flex-col gap-3">
        <span className="ml-auto h-9 w-1/2 rounded-xl bg-surface-2" />
        <span className="h-3.5 w-5/6 rounded-sm bg-surface-2" />
        <span className="h-3.5 w-3/5 rounded-sm bg-surface-2" />
      </div>
    </div>
  );
}
