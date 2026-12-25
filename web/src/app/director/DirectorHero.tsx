import type { JSX } from "react";
import { haptic } from "@/platform/haptic";
import { SUGGESTION_CHIP } from "../chat/EmptyChatHero";
import { useDirector } from "./DirectorScope";
import { DotOrb } from "./DotOrb";

export const DIRECTOR_SUGGESTIONS = [
  "What needs me?",
  "What's running?",
  "Catch me up",
  "What should I say next?",
  "Check my chats every 30 min",
] as const;

/**
 * Empty state for the persistent Director conversation: glowing Dot orb,
 * its name, and a few starting points.
 */
export function DirectorHero({
  onPick,
}: {
  onPick: (text: string) => void;
}): JSX.Element {
  const director = useDirector();
  const accent = director?.accent ?? "blue";

  return (
    <div
      data-testid="director-empty"
      className="empty-chat-hero my-auto flex min-w-0 flex-col items-center gap-6 px-4 py-12 text-center"
    >
      <DotOrb size="hero" accent={accent} />
      <h2 className="text-large-title font-semibold tracking-[-0.02em] text-foreground">
          Director
        </h2>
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
