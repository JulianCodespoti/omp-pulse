import type { JSX } from "react";
import { haptic } from "@/platform/haptic";
import { SUGGESTION_CHIP } from "../chat/EmptyChatHero";
import { useDirector } from "./DirectorScope";
import { DotOrb } from "./DotOrb";

export const DIRECTOR_SUGGESTIONS = [
  "What's running right now?",
  "Anything waiting on me?",
  "Summarise recent progress",
  "Check git changes across chats",
] as const;

/**
 * Empty state for the persistent Director conversation: glowing Dot orb,
 * concise greeting, and four fleet-aware starting points.
 */
export function DirectorHero({
  onPick,
}: {
  onPick: (text: string) => void;
}): JSX.Element {
  const director = useDirector();
  const accent = director?.accent ?? "blue";
  const fleet = director?.fleet ?? { total: 0, running: 0, awaiting: 0 };

  const statusLine =
    fleet.total > 0
      ? `Watching ${fleet.total} ${fleet.total === 1 ? "chat" : "chats"}. Ask about any of them, or tell me what to send.`
      : "Always on across your chats. Ask for status, read progress, or send instructions to any agent.";

  return (
    <div
      data-testid="director-empty"
      className="empty-chat-hero my-auto flex min-w-0 flex-col items-center gap-6 px-4 py-12 text-center"
    >
      <DotOrb size="hero" accent={accent} />
      <div className="flex min-w-0 flex-col items-center gap-2">
        <h2 className="text-large-title font-semibold tracking-[-0.02em] text-foreground">
          Director
        </h2>
        <p className="max-w-[30ch] text-balance text-ui text-muted-foreground">
          {statusLine}
        </p>
      </div>
      <div className="flex flex-wrap justify-center gap-2" role="group" aria-label="Suggestions">
        {DIRECTOR_SUGGESTIONS.map((text) => (
          <button
            key={text}
            type="button"
            data-testid="director-suggestion"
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
