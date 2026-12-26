import type { JSX, ReactNode } from "react";
import { MessageCircleQuestionIcon, RepeatIcon, type LucideIcon } from "lucide-react";

import { haptic } from "@/platform/haptic";
import { SuggestionPill } from "../chat/EmptyChatHero";
import { DirectorMark } from "./DirectorMark";

const DIRECTOR_SUGGESTIONS: readonly { text: string; Icon: LucideIcon }[] = [
  { text: "What should I say next?", Icon: MessageCircleQuestionIcon },
  { text: "Check my chats every 30 min", Icon: RepeatIcon },
];

/**
 * A Director conversation before its first message: its mark, how the chats stand (`children`) and what else
 * it is for. What needs the reader and what is running are not questions to ask: they are answered above.
 */
export function DirectorHero({ onPick, children }: { onPick: (text: string) => void; children: ReactNode }): JSX.Element {
  return (
    <div
      data-testid="director-empty"
      className="empty-chat-hero my-auto flex min-w-0 flex-col items-center gap-8 py-8"
    >
      <DirectorMark className="w-20 text-primary-text" />
      {children}
      <div className="flex w-full flex-wrap justify-center gap-2" role="group" aria-label="Suggestions">
        {DIRECTOR_SUGGESTIONS.map(({ text, Icon }) => (
          <SuggestionPill
            key={text}
            Icon={Icon}
            testId="director-suggestion"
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
