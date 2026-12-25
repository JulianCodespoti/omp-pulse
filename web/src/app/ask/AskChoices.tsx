import { useState, type JSX } from "react";

import { cn } from "@/lib/utils";

import { askChoiceLead } from "../../runtime/ask-content";
import type { ExtensionAskQuestion, ExtensionDialogOption } from "../../runtime/extension-dialogs";
import { ChoiceMark, OptionPreview } from "../chat/choice-parts";
import { SearchField } from "../ui/SearchField";
import { AskContent } from "./AskContent";
import { AskText } from "./AskText";

/** The words that name a choice stand out from the ones that explain it. */
export function ChoiceLabel({ option }: { option: ExtensionDialogOption }): JSX.Element {
  if (option.title?.length) return <AskText spans={option.title} isPlain />;
  const lead = askChoiceLead(option.label);
  if (lead >= option.label.length) return <>{option.label}</>;
  return <><span className="font-semibold">{option.label.slice(0, lead)}</span><span className="text-muted-foreground">{option.label.slice(lead)}</span></>;
}

/** Links in a label: a choice is a button, and nothing in a button can be tapped by itself. */
function linksOf(option: ExtensionDialogOption) {
  return (option.title ?? []).filter((span) => span.href);
}

function Choice({ question, option, index, isPicked, isBusy, onPick }: {
  question: ExtensionAskQuestion;
  option: ExtensionDialogOption;
  index: number;
  isPicked: boolean;
  isBusy: boolean;
  onPick: (label: string) => void;
}): JSX.Element {
  const links = linksOf(option);
  const more = !!option.description || !!option.blocks?.length || links.length > 0;
  return (
    <div className={cn("rounded-xl bg-surface-2 transition-colors motion-reduce:transition-none", isPicked && "bg-surface-3 ring-1 ring-primary/60", option.disabled && "opacity-60")}>
      <button
        type="button"
        role={question.multi ? "checkbox" : "radio"}
        aria-checked={isPicked}
        disabled={isBusy || option.disabled}
        data-testid="extension-dialog-ask-option"
        onClick={() => onPick(option.label)}
        className={cn(
          "pressable flex w-full items-center gap-3 rounded-xl px-4 text-left text-body leading-snug text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
          more ? "min-h-11 pb-1 pt-3" : "min-h-14 py-3",
        )}
      >
        <ChoiceMark multi={question.multi} checked={isPicked} />
        <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
          <span className="break-words [overflow-wrap:anywhere]"><ChoiceLabel option={option} /></span>
          {index === question.recommended ? <span className="text-meta font-medium text-foreground">Recommended</span> : null}
          {option.disabled ? <span className="text-meta text-muted-foreground">Not available</span> : null}
        </span>
      </button>
      {more ? (
        // The rest of a choice belongs to it: a tap on it picks it, unless it is on a link or a picture.
        <div
          className="space-y-2 pb-3 pl-13 pr-4 text-ui text-muted-foreground"
          onClick={(event) => {
            if (!isBusy && !option.disabled && !(event.target as Element).closest("a,button,summary,details,pre")) onPick(option.label);
          }}
        >
          {option.description ? <p className="whitespace-pre-line break-words [overflow-wrap:anywhere]">{option.description}</p> : null}
          <AskContent blocks={option.blocks} size="ui" />
          {links.length ? <p className="flex flex-wrap gap-x-4 gap-y-2">{links.map((span, at) => <AskText key={at} spans={[{ text: span.text, href: span.href }]} />)}</p> : null}
        </div>
      ) : null}
      <OptionPreview preview={option.preview} />
    </div>
  );
}

/** A deck card: its two answers side by side, "no" on the left as omp swipes them. A second tap takes it back. */
function Verdict({ question, picked, isBusy, onPick }: { question: ExtensionAskQuestion; picked: readonly string[]; isBusy: boolean; onPick: (label: string) => void }): JSX.Element {
  const isLong = question.options.some((option) => option.label.length > 16);
  return (
    <div className={cn("grid gap-2", isLong ? "grid-cols-1" : "grid-cols-2")}>
      {(isLong ? question.options : question.options.toReversed()).map((option) => {
        const isPicked = picked.includes(option.label);
        return (
          <button
            key={option.label}
            type="button"
            role="radio"
            aria-checked={isPicked}
            disabled={isBusy}
            data-testid="extension-dialog-ask-option"
            onClick={() => onPick(option.label)}
            className="pressable min-h-12 rounded-xl bg-surface-2 px-3 py-2 text-body font-medium text-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring aria-checked:bg-primary aria-checked:text-primary-foreground motion-reduce:transition-none"
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

type ChoicesProps = { question: ExtensionAskQuestion; picked: readonly string[]; isBusy: boolean; onPick: (label: string) => void };

function Rows({ question, picked, isBusy, onPick, wanted = "" }: ChoicesProps & { wanted?: string }): JSX.Element {
  const words = wanted.trim().toLowerCase();
  const shown = question.options.map((option, index) => ({ option, index }))
    .filter(({ option }) => !words || `${option.label} ${option.group ?? ""}`.toLowerCase().includes(words));
  return (
    <>
      {shown.map(({ option, index }, at) => (
        <div key={index} className="contents">
          {option.group && option.group !== shown[at - 1]?.option.group ? <p className="pt-1 text-meta font-medium text-muted-foreground">{option.group}</p> : null}
          <AskContent blocks={option.before} className={index ? "pt-1" : undefined} />
          <Choice question={question} option={option} index={index} isPicked={picked.includes(option.label)} isBusy={isBusy} onPick={onPick} />
        </div>
      ))}
      {shown.length || !words ? null : <p className="py-3 text-center text-ui text-muted-foreground">Nothing in the list matches.</p>}
    </>
  );
}

/** From here on a list gets a box of its own, so what follows it is not pages away. */
const LONG_LIST = 9;

/** The time zones, the branches: a list to search, with what is picked said over it. */
function LongList(props: ChoicesProps): JSX.Element {
  const [wanted, setWanted] = useState("");
  return (
    <>
      <p className="text-ui text-muted-foreground" data-testid="ask-list-picked">
        {props.picked.length ? <>Picked: <span className="font-medium text-foreground">{props.picked.join(", ")}</span> · </> : null}
        {props.question.options.length} to choose from
      </p>
      <SearchField value={wanted} onChange={setWanted} placeholder="Search the list" testId="ask-list-search" />
      <div className="flex max-h-72 flex-col gap-2 overflow-y-auto overscroll-contain rounded-xl p-px" data-testid="ask-list">
        <Rows {...props} wanted={wanted} />
      </div>
    </>
  );
}

export function AskChoices(props: ChoicesProps): JSX.Element {
  if (props.question.form?.card) return <Verdict {...props} />;
  return props.question.form?.select && props.question.options.length >= LONG_LIST ? <LongList {...props} /> : <Rows {...props} />;
}
