/** The curtain over a chat that is opening, and the parts of the screen that wait for it to lift. */
import { useCallback, useContext, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { ConversationContent, type ConversationContentProps } from "@/components/ai-elements/conversation";
import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { cn } from "@/lib/utils";

import { arrived } from "../../platform/arrival";
import { useBlurComposerOnScroll } from "../composer/blur-on-scroll";
import { ChatReadObserver, type ChatInboxStrip } from "../inbox/ChatInboxStrip";
import { LoadEarlier } from "../LoadEarlier";
import { SessionResources } from "../parts/SessionResources";
import { CURTAINED, OPENING_FADE, Opening } from "./OpenReveal";
import { ReadingPosition } from "./ReadingPosition";

export function ChatOpening({ visit, isNew, children }: { visit: string; isNew: boolean; children: ReactNode }) {
  // Do not key this provider: switching sessions must not remount the pager
  // and composer. A delayed measurement cannot reveal a different visit.
  const [ready, setReady] = useState<{ visit: string; fade: boolean } | null>(null);
  const onReveal = useCallback((options?: { fade: boolean }) => {
    arrived();
    setReady({ visit, fade: options?.fade === true });
  }, [visit]);
  const value = useMemo(() => ({
    // A chat that has just begun holds the reader's own message, and nothing that could still move it.
    revealed: isNew || ready?.visit === visit,
    fade: ready?.visit === visit && ready.fade,
    onReveal,
  }), [ready, visit, isNew, onReveal]);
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
  // Only the padding needs the changing height. Stop it at the rows or
  // Chromium restyles every word and tool button for each new draft line.
  // `relative`: SendAnchor's end marker is positioned against the transcript content.
  return (
    <SessionResources sessionPath={sessionPath}>
      <ConversationContent
        {...props}
        className={cn(className, "relative pb-[calc(var(--composer-height,7rem)+1rem)] *:[--composer-height:initial]")}
        scrollClassName={cn(
          scrollClassName,
          !revealed && CURTAINED,
          fade && OPENING_FADE,
        )}
      />
    </SessionResources>
  );
}
