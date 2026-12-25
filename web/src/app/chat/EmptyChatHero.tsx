import type { JSX, ReactNode } from "react";
import { BookOpenIcon, FlaskConicalIcon, HistoryIcon, ScanSearchIcon, type LucideIcon } from "lucide-react";

import { haptic } from "@/platform/haptic";

/** Starting points that make sense in any repo; each fills the composer, never sends. */
export const SUGGESTIONS: readonly { text: string; Icon: LucideIcon }[] = [
  { text: "Explain this project", Icon: BookOpenIcon },
  { text: "Summarise recent changes", Icon: HistoryIcon },
  { text: "Find and fix a failing test", Icon: FlaskConicalIcon },
  { text: "Review the last commit", Icon: ScanSearchIcon },
];

/** The pill of every empty chat, the home screen's and Director's included: what it does, as a picture and a few words. */
export function SuggestionPill({ Icon, testId, onClick, children }: { Icon: LucideIcon; testId: string; onClick: () => void; children: ReactNode }): JSX.Element {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="press-bounce inline-flex min-h-11 max-w-full items-center gap-2.5 rounded-full bg-surface-2 px-4 py-2 text-row text-foreground outline-none transition-transform duration-[var(--dur-fast)] active:scale-[0.96] active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
    >
      <Icon aria-hidden className="size-[18px] shrink-0 text-muted-foreground" strokeWidth={1.75} />
      <span className="min-w-0 truncate">{children}</span>
    </button>
  );
}

/**
 * A new chat's empty state, after ChatGPT's: one large greeting and a few
 * tappable starting points. A pill only prefills the composer so the prompt
 * can still be edited before it goes.
 */
export function EmptyChatHero({ project, onPick }: { project: string | null; onPick: (text: string) => void }): JSX.Element {
  return (
    <div data-testid="chat-empty" className="empty-chat-hero my-auto flex min-w-0 flex-col items-center gap-6 px-3 py-12 text-center">
      <div className="flex min-w-0 flex-col items-center gap-1.5">
        <h2 className="max-w-[16ch] text-balance text-large-title font-semibold text-foreground">What should we work on?</h2>
        {project ? <p className="max-w-full truncate text-note text-tertiary">{project}</p> : null}
      </div>
      <div className="flex w-full flex-wrap justify-center gap-2" role="group" aria-label="Suggestions">
        {SUGGESTIONS.map(({ text, Icon }) => (
          <SuggestionPill
            key={text}
            Icon={Icon}
            testId="chat-suggestion"
            onClick={() => {
              haptic("light");
              onPick(text);
            }}
          >
            {text}
          </SuggestionPill>
        ))}
      </div>
    </div>
  );
}
