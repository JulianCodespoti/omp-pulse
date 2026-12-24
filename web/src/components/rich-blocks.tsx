import { CheckIcon, ChevronRightIcon, CircleIcon, CircleXIcon, InfoIcon, LightbulbIcon, OctagonAlertIcon, TriangleAlertIcon, type LucideIcon } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { isCallout, parseRichBlocks, parseStat, parseStep, richItems, type CalloutName, type RichSegment, type StepState } from "@/domain/rich-blocks";
import { cn } from "@/lib/utils";

/** Draws one run of ordinary Markdown. `tail`: the reply is still arriving into this run. */
export type RenderMarkdown = (text: string, tail: boolean) => ReactNode;

const CALLOUT: Record<CalloutName, { label: string; icon: LucideIcon; tone: string }> = {
  note: { label: "Note", icon: InfoIcon, tone: "text-primary-text" },
  insight: { label: "Insight", icon: LightbulbIcon, tone: "text-primary-text" },
  important: { label: "Important", icon: OctagonAlertIcon, tone: "text-primary-text" },
  tip: { label: "Tip", icon: LightbulbIcon, tone: "text-success" },
  warning: { label: "Warning", icon: TriangleAlertIcon, tone: "text-warning" },
  caution: { label: "Caution", icon: OctagonAlertIcon, tone: "text-danger" },
};

const STEP: Record<StepState, { label: string; icon: LucideIcon; tone: string }> = {
  done: { label: "Done", icon: CheckIcon, tone: "text-tertiary" },
  failed: { label: "Failed", icon: CircleXIcon, tone: "text-danger" },
  open: { label: "Not done", icon: CircleIcon, tone: "text-muted-foreground" },
};

/** A reply with rich blocks: its Markdown runs in order, the blocks drawn between them. */
export function RichBlocks({ segments, render, live }: { segments: readonly RichSegment[]; render: RenderMarkdown; live: boolean }): ReactNode {
  return segments.map((segment, at) => {
    const tail = live && at === segments.length - 1;
    if (segment.kind === "markdown") return <div key={at} className="min-w-0">{render(segment.text, tail)}</div>;
    if (segment.kind === "block") return <Block key={at} block={segment} render={render} live={tail} />;
    if (segment.name === "tabs") return <Tabs key={at} members={segment.members} render={render} live={tail} />;
    return (
      <div key={at} data-rich={segment.name} className="my-3 grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-2">
        {segment.members.map((member, index) => (
          <div key={index} className="min-w-0 rounded-lg bg-surface-1 px-4 py-3">
            {member.kind === "block" && member.title ? <p className="!mt-0 !mb-1.5 font-medium">{inline(member.title)}</p> : null}
            <Body text={bodyOf(member)} members={member.kind === "group" ? [member] : undefined} render={render} live={tail && index === segment.members.length - 1} />
          </div>
        ))}
      </div>
    );
  });
}

function bodyOf(segment: RichSegment): string {
  return segment.kind === "markdown" ? segment.text : segment.kind === "block" ? segment.body : "";
}

/** Nested content: more blocks, or Markdown. Only an open block can still grow. */
function Body({ text, members, render, live }: { text: string; members?: RichSegment[]; render: RenderMarkdown; live: boolean }) {
  return (
    <div className="min-w-0 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <RichBlocks segments={members ?? parseRichBlocks(text, live)} render={render} live={live} />
    </div>
  );
}

function Block({ block, render, live: tail }: { block: Extract<RichSegment, { kind: "block" }>; render: RenderMarkdown; live: boolean }) {
  const live = tail && !block.closed;
  const body = <Body text={block.body} render={render} live={live} />;
  const title = block.title ? <p className="!mt-3 !mb-1.5 font-medium">{inline(block.title)}</p> : null;
  if (isCallout(block.name)) {
    const { label, icon: Icon, tone } = CALLOUT[block.name];
    return (
      <div data-rich={block.name} role="note" className="my-3 min-w-0 rounded-lg bg-surface-1 px-4 py-3">
        <p className="!my-0 flex items-start gap-2 font-medium">
          <Icon aria-hidden className={cn("mt-1 size-4 shrink-0", tone)} strokeWidth={1.75} />
          <span className="min-w-0">{block.title ? <><span className="sr-only">{label}: </span>{inline(block.title)}</> : label}</span>
        </p>
        {block.body.trim() ? <div className="mt-1.5">{body}</div> : null}
      </div>
    );
  }
  if (block.name === "details") {
    return (
      <details data-rich="details" className="group/fold my-3 min-w-0">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform duration-[var(--dur-fast)] group-open/fold:rotate-90 motion-reduce:transition-none" />
          <span className="min-w-0">{block.title ? inline(block.title) : "Details"}</span>
        </summary>
        <div className="pb-3">{body}</div>
      </details>
    );
  }
  const items = block.name === "steps" || block.name === "stats" ? richItems(block.body) : null;
  if (!items) return <div data-rich={block.name} className="my-3 min-w-0">{title}{body}</div>;
  if (block.name === "stats") {
    return (
      <div data-rich="stats" className="my-3 min-w-0">
        {title}
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,6.5rem),1fr))] gap-x-4 gap-y-3">
          {items.map((item, at) => {
            const { value, before, label } = parseStat(item);
            return (
              <div key={at} className="flex min-w-0 flex-col">
                {label ? <dt className="text-meta text-tertiary [overflow-wrap:anywhere]">{inline(label)}</dt> : null}
                <dd className="order-first text-title font-medium tabular-nums [overflow-wrap:anywhere]">{inline(value)}</dd>
                {before ? <dd className="text-meta tabular-nums text-tertiary">was {inline(before)}</dd> : null}
              </div>
            );
          })}
        </dl>
      </div>
    );
  }
  return (
    <div data-rich="steps" className="my-3 min-w-0">
      {title}
      <ol className="!my-0 flex list-none flex-col gap-2 !pl-0">
        {items.map((item, at) => {
          const { state, text } = parseStep(item);
          const { label, icon: Icon, tone } = STEP[state ?? "open"];
          return (
            <li key={at} className="!my-0 flex min-w-0 items-start gap-2.5">
              {state ? <><Icon aria-hidden className={cn("mt-1 size-4 shrink-0", tone)} /><span className="sr-only">{label}: </span></>
                : <span aria-hidden className="mt-[0.6rem] ml-[0.3125rem] mr-[0.3125rem] size-1.5 shrink-0 rounded-full bg-muted-foreground" />}
              <div className="min-w-0 flex-1"><Body text={text} render={render} live={live && at === items.length - 1} /></div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Tabs({ members, render, live }: { members: readonly RichSegment[]; render: RenderMarkdown; live: boolean }) {
  const [chosen, setChosen] = useState(0);
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const selected = Math.min(chosen, members.length - 1);
  const member = members[selected];
  if (!member) return null;
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (selected + step + members.length) % members.length;
    setChosen(next);
    list.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  };
  return (
    <div data-rich="tabs" className="my-3 min-w-0">
      <div ref={list} role="tablist" onKeyDown={onKeyDown} className="no-scrollbar flex gap-4 overflow-x-auto border-b border-hairline">
        {members.map((tab, at) => (
          <button
            key={at}
            type="button"
            role="tab"
            id={`${id}-${at}`}
            aria-selected={at === selected}
            aria-controls={`${id}-panel`}
            tabIndex={at === selected ? 0 : -1}
            onClick={() => setChosen(at)}
            className={cn(
              "min-h-11 shrink-0 border-b-2 text-ui outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              at === selected ? "border-foreground text-foreground" : "border-transparent text-tertiary",
            )}
          >
            {tab.kind === "block" && tab.title ? inline(tab.title) : `Tab ${at + 1}`}
          </button>
        ))}
      </div>
      <div key={selected} role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${selected}`} className="py-3">
        <Body text={bodyOf(member)} members={member.kind === "group" ? [member] : undefined} render={render} live={live && selected === members.length - 1} />
      </div>
    </div>
  );
}

/** Titles, labels and figures hold short text: only code and bold are drawn, everything else stays as written. */
function inline(text: string): ReactNode {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/);
  if (parts.length === 1) return text;
  return parts.map((part, at) => part.startsWith("`") && part.length > 2 ? <code key={at}>{part.slice(1, -1)}</code>
    : part.startsWith("**") && part.length > 4 ? <strong key={at}>{part.slice(2, -2)}</strong> : part);
}
