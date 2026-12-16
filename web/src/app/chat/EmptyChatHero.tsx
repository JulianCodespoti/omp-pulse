import type { JSX } from "react";
import { haptic } from "@/platform/haptic";

/** Shared pill style for empty-chat and home-screen prompt suggestions. */
export const SUGGESTION_CHIP =
  "press-bounce min-h-11 rounded-full bg-surface-2/80 px-4 py-2 text-ui text-foreground ring-1 ring-inset ring-border-subtle shadow-[inset_0_1px_0_oklch(1_0_0/0.06)] outline-none transition-transform duration-[var(--dur-fast)] active:scale-[0.96] active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none";

/** Starting points that make sense in any repo; each fills the composer, never sends. */
export const SUGGESTIONS = [
  "Explain this project",
  "Summarise recent changes",
  "Find and fix a failing test",
  "Review the last commit",
] as const;

/**
 * A new chat's empty state, after ChatGPT's: one large greeting and a few
 * tappable starting points. A chip only prefills the composer so the prompt
 * can still be edited before it goes.
 */
export function EmptyChatHero({ project, onPick }: { project: string | null; onPick: (text: string) => void }): JSX.Element {
  return (
    <div data-testid="chat-empty" className="empty-chat-hero my-auto flex min-w-0 flex-col items-center gap-6 px-3 py-12 text-center">
      <div className="flex min-w-0 flex-col items-center gap-1.5">
        <h2 className="max-w-[16ch] text-balance text-large-title font-semibold tracking-[-0.02em] text-foreground">What should we work on?</h2>
        {project ? <p className="max-w-full truncate text-meta text-muted-foreground">in {project}</p> : null}
      </div>
      <div className="flex flex-wrap justify-center gap-2" role="group" aria-label="Suggestions">
        {SUGGESTIONS.map((text) => (
          <button
            key={text}
            type="button"
            data-testid="chat-suggestion"
            onClick={() => {
              haptic("light");
              onPick(text);
            }}
            className={SUGGESTION_CHIP}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}
