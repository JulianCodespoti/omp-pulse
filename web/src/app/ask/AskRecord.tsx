import { CheckIcon } from "lucide-react";
import type { JSX } from "react";

import { cn } from "@/lib/utils";

import type { AskContent as Asked, ExtensionAskQuestion } from "../../runtime/extension-dialogs";
import { Chip } from "../ui/Chip";
import { ChoiceLabel } from "./AskChoices";
import { AskContent } from "./AskContent";
import { AskTitle, isLoneBox } from "./AskForm";

/** Which choices an answer names. omp records the labels joined by commas, which a label may hold itself. */
function pickedOf(question: ExtensionAskQuestion, answer: string): { picked: ReadonlySet<string>; said: string } {
  const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
  const picked = new Set<string>();
  let rest = squash(answer);
  // The longest first: "Yes" is also the start of "Yes, but later".
  for (const option of question.options.toSorted((a, b) => b.label.length - a.label.length)) {
    // omp's label also holds what this client shows beneath it.
    const label = squash(option.label);
    const at = rest === label || rest.startsWith(`${label}, `) || rest.startsWith(`${label} `) ? 0 : rest.indexOf(`, ${label}`);
    if (!label || at < 0) continue;
    picked.add(option.label);
    if (!question.multi) return { picked, said: "" };
    rest = squash(rest.slice(0, at) + rest.slice(at + label.length + (at ? 2 : 0))).replace(/^,\s*/, "");
  }
  return { picked, said: rest.replace(/^Other(?: \(type your own\))?: /, "") };
}

/**
 * A question as it was asked, and what was answered: in the transcript, and
 * where this phone can read a question but not answer it.
 */
export function AskRecord({ asked, answers }: { asked: Asked; answers?: readonly string[] }): JSX.Element {
  return (
    <div data-testid="ask-record" className="space-y-5 text-body text-foreground">
      {asked.questions.map((question, index) => {
        const answer = answers?.[index];
        const { picked, said } = answer ? pickedOf(question, answer) : { picked: new Set<string>(), said: "" };
        return (
          <section key={question.id} className={cn("space-y-2.5", index > 0 && "border-t border-hairline pt-4")}>
            <AskContent blocks={question.before} />
            {question.header ? <Chip>{question.header}</Chip> : null}
            {isLoneBox(question) ? null : <AskTitle question={question} />}
            <AskContent blocks={question.blocks} />
            {question.options.length ? (
              <ul className="space-y-2">
                {question.options.map((option, at) => {
                  const isPicked = picked.has(option.label);
                  return (
                    <li key={at} className={cn("flex gap-2.5", answers && !isPicked && "text-muted-foreground")}>
                      <span aria-hidden className="flex h-[1.5em] w-5 shrink-0 items-center justify-center">
                        {isPicked ? <CheckIcon className="size-4 text-primary-text" strokeWidth={2.5} /> : <span className="size-1.5 rounded-full bg-muted-foreground/60" />}
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <AskContent blocks={option.before} size="ui" />
                        <p className="break-words [overflow-wrap:anywhere]">
                          <ChoiceLabel option={option} />
                          {isPicked ? <span className="sr-only"> (your answer)</span> : null}
                        </p>
                        {option.description ? <p className="text-ui text-muted-foreground">{option.description}</p> : null}
                        <AskContent blocks={option.blocks} size="ui" className="text-ui text-muted-foreground" />
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {said ? <p data-testid="ask-said" className="whitespace-pre-wrap break-words rounded-xl bg-surface-2 px-4 py-3 [overflow-wrap:anywhere]"><span className="text-meta text-muted-foreground">Your answer</span><br />{said}</p> : null}
            {answers && !answer ? <p className="text-meta text-muted-foreground">Left blank</p> : null}
            <AskContent blocks={question.after} />
          </section>
        );
      })}
      <AskContent blocks={asked.after} />
    </div>
  );
}
