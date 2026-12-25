import type { JSX } from "react";
import { ActivityIcon, BellDotIcon, MessageCircleQuestionIcon, NewspaperIcon, RepeatIcon, type LucideIcon } from "lucide-react";

import { haptic } from "@/platform/haptic";
import { SuggestionPill } from "../chat/EmptyChatHero";
import { DirectorMark } from "./DirectorMark";

const DIRECTOR_SUGGESTIONS: readonly { text: string; Icon: LucideIcon }[] = [
  { text: "What needs me?", Icon: BellDotIcon },
  { text: "What's running?", Icon: ActivityIcon },
  { text: "Catch me up", Icon: NewspaperIcon },
  { text: "What should I say next?", Icon: MessageCircleQuestionIcon },
  { text: "Check my chats every 30 min", Icon: RepeatIcon },
];

/** A Director conversation before its first message: the mark, the name and a few starting points. */
export function DirectorHero({ onPick }: { onPick: (text: string) => void }): JSX.Element {
  return (
    <div
      data-testid="director-empty"
      className="empty-chat-hero my-auto flex min-w-0 flex-col items-center gap-6 px-4 py-12 text-center"
    >
      <DirectorMark className="w-28 text-primary-text" />
      <h2 className="text-large-title font-semibold tracking-[-0.02em] text-foreground">Director</h2>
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
