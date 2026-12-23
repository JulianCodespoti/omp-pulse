/** The curtain over a chat that is opening, and the parts of the screen that wait for it to lift. */
import { createContext, useCallback, useContext, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { ConversationContent, type ConversationContentProps } from "@/components/ai-elements/conversation";
import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { cn } from "@/lib/utils";

import { useBlurComposerOnScroll } from "../composer/blur-on-scroll";
import { ChatReadObserver, type ChatInboxStrip } from "../inbox/ChatInboxStrip";
import { LoadEarlier } from "../LoadEarlier";
import { SessionResources } from "../parts/SessionResources";
import { ReadingPosition } from "./ReadingPosition";

// The opening curtain changes once per visit. Lifting it used to synchronously
// render the composer, header, all the timeline wrappers and the drawers again
// before the browser could paint. Only consumers of the reveal state need to update.
export const Opening = createContext({ revealed: false, fade: false, onReveal: (_options?: { fade: boolean }) => { } });

export function ChatOpening({ visit, children }: { visit: string; children: ReactNode }) {
  // Do not key this provider: switching sessions must not remount the pager
  // and composer. A delayed measurement cannot reveal a different visit.
  const [ready, setReady] = useState<{ visit: string; fade: boolean } | null>(null);
  const onReveal = useCallback((options?: { fade: boolean }) => {
    setReady({ visit, fade: options?.fade === true });
  }, [visit]);
  const value = useMemo(() => ({
    revealed: ready?.visit === visit,
    fade: ready?.visit === visit && ready.fade,
    onReveal,
  }), [ready, visit, onReveal]);
  return <Opening.Provider value={value}>{children}</Opening.Provider>;
}

export function OpeningPosition(props: Omit<ComponentProps<typeof ReadingPosition>, "revealed" | "onReveal">) {
  const { revealed, onReveal } = useContext(Opening);
  return <ReadingPosition {...props} revealed={revealed} onReveal={onReveal} />;
}

export function EarlierPage(props: Omit<ComponentProps<typeof LoadEarlier>, "revealed">) {
  return <LoadEarlier {...props} revealed={useContext(Opening).revealed} />;
}

export function OpenInbox({ atLatest, ...props }: ComponentProps<typeof ChatInboxStrip>) {
  const { revealed } = useContext(Opening);
  return <ChatReadObserver {...props} atLatest={revealed && atLatest} />;
}

/**
 * The transcript's bottom clearance exists for the jump-to-latest button,
 * which shows only away from the bottom (it floats at bottom-3: 44px + 12px).
 * Always padding it made a short chat at 150% text a little taller than the
 * screen, so it opened scrolled with its first message under the header above
 * a blank band. At the bottom, a short chat now fits and stays pinned to the top.
 */
export function TranscriptContent({ sessionPath, className, scrollClassName, ...props }: ConversationContentProps & { sessionPath: string | null }) {
  const { revealed, fade } = useContext(Opening);
  // The keyed Conversation owns this ref. Feeding its node back up through
  // ChatScreen state forced a second render of the entire opening transcript.
  useBlurComposerOnScroll(useTranscriptViewport().scrollRef);
  // --composer-height is the floating composer's own height (Composer writes it on <html>). Constant: the Down button now
  // appears only far from the end, where nothing needs the extra room, and a padding that toggled with it shifted the layout.
  // `relative`: SendAnchor's end marker is positioned against the transcript content.
  return (
    <SessionResources sessionPath={sessionPath}>
      <ConversationContent
        {...props}
        className={cn(className, "relative pb-[calc(var(--composer-height,7rem)+1rem)]")}
        scrollClassName={cn(
          scrollClassName,
          !revealed && "opacity-0",
          fade && "transition-opacity duration-[120ms] ease-[var(--ease-smooth)] motion-reduce:transition-none",
        )}
      />
    </SessionResources>
  );
}
