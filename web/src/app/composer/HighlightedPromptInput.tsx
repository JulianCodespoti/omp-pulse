import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { claimReplyHint } from "../../platform/reply-hint";
import { PromptInputTextarea } from "@/components/ai-elements/prompt-input";
import { MagicKeywordText } from "../parts/MagicKeywordText";
import type { MagicKeyword } from "../../domain/magic-keywords";

interface ReplyGhost {
  id: string;
  text: string;
  accept: () => void;
  cycle?: (delta: number) => void;
}

// The computed `font` shorthand is empty with our font variants. Give both
// paints the same type and padding instead of guessing them from the parent.
const DRAFT_TEXT = "px-1 py-2.5 text-body";

/** A paint-only layer: the native textarea remains the sole editor and accessible value. */
export function HighlightedPromptInput({ keywords, ghost, ...props }: ComponentProps<typeof PromptInputTextarea> & {
  keywords: readonly MagicKeyword[] | null;
  ghost?: ReplyGhost;
}) {
  const wrapper = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const enabled = Boolean(keywords?.length);
  const ghostId = useId();
  const [editing, setEditing] = useState(false);
  const [hintFor, setHintFor] = useState<string | null>(null);
  const swipe = useRef<{ x: number; y: number; id: string } | null>(null);
  useLayoutEffect(() => {
    if (!ghost || !editing) {
      setHintFor(null);
    } else if (claimReplyHint()) {
      setHintFor(ghost.id);
    }
  }, [editing, ghost?.id]);
  useLayoutEffect(() => {
    if (!enabled) return;
    const input = wrapper.current?.querySelector("textarea"), layer = overlay.current;
    if (!input || !layer) return;
    const position = () => { layer.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`; };
    const sync = () => {
      // Leave the fractional width to layout. Rounding 373.5 to clientWidth
      // let the colour fit on the line above the word. Only a scrollbar
      // takes space from the native editor that the layer doesn't share.
      layer.style.marginInlineEnd = `${input.offsetWidth - input.clientWidth}px`;
      position();
    };
    sync();
    input.addEventListener("scroll", position, { passive: true });
    const observer = new ResizeObserver(sync);
    observer.observe(input);
    return () => { observer.disconnect(); input.removeEventListener("scroll", position); };
  }, [enabled, props.className]);
  const showHint = editing && hintFor === ghost?.id;
  return <div ref={wrapper} className="relative grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
    <PromptInputTextarea {...props}
      className={`col-start-1 row-start-1 ${DRAFT_TEXT} ${props.className ?? ""}`}
      aria-describedby={ghost ? ghostId : props["aria-describedby"]}
      onFocus={e => { setEditing(true); props.onFocus?.(e); }}
      onBlur={e => { setEditing(false); props.onBlur?.(e); }}
      onTouchStart={e => {
        const start = e.touches[0];
        swipe.current = ghost?.cycle && e.touches.length === 1 ? { x: start.clientX, y: start.clientY, id: ghost.id } : null;
      }}
      onTouchEnd={e => {
        const start = swipe.current, end = e.changedTouches[0];
        swipe.current = null;
        if (!start || !end || start.id !== ghost?.id || e.currentTarget.value) return;
        const dx = end.clientX - start.x;
        if (Math.abs(dx) > Math.max(48, Math.abs(end.clientY - start.y) * 2)) ghost.cycle?.(dx < 0 ? 1 : -1);
      }}
    />
    {/* The real editor owns the caret, taps and form value. Sharing its grid
        cell lets the focused suggestion wrap without adding a second row. */}
    {ghost && <div id={ghostId} data-testid="composer-reply-ghost"
      className={`pointer-events-none col-start-1 row-start-1 min-w-0 max-h-40 overflow-hidden ${DRAFT_TEXT} text-tertiary ${editing ? "[overflow-wrap:anywhere]" : "truncate"}`}>
      <span>{ghost.text}</span>
      {editing && <button type="button" aria-label="Accept prediction" tabIndex={-1}
        className={showHint ? "pointer-events-auto relative ml-1.5 inline-block whitespace-nowrap rounded-md bg-foreground/10 px-2 py-0.5 align-middle text-meta leading-tight text-muted-foreground after:absolute after:-inset-y-2 after:inset-x-0 after:content-['']" : "sr-only"}
        data-testid={showHint ? "composer-reply-hint" : undefined}
        onPointerDown={event => event.preventDefault()} onClick={ghost.accept}>{showHint ? "Space to accept" : null}</button>}
    </div>}
    {enabled && <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden" style={{ zIndex: 1 }}>
      <div ref={overlay} className={DRAFT_TEXT} data-testid="composer-keyword-overlay" style={OVERLAY_STYLE}>
        <MagicKeywordText text={String(props.value ?? "")} keywords={keywords ?? []} />
        {/* Preserve the final empty textarea line without changing submitted bytes. */}
        {"\u200b"}
      </div>
    </div>}
  </div>;
}
const OVERLAY_STYLE: CSSProperties = {
  boxSizing: "border-box", color: "transparent", whiteSpace: "pre-wrap", overflowWrap: "break-word", textRendering: "auto",
};
