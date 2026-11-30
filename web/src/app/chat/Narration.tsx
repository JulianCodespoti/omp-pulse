import { CheckIcon, ChevronUpIcon, CircleHelpIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";
import type { Narration as NarrationData, NarrationEntry, NarrationState } from "../../runtime/narration";
import { BottomSheet } from "../ui/Sheet";

const LABEL: Record<NarrationState, string> = { working: "Working", stuck: "Stuck", waiting: "Needs you", done: "Done" };
const DOT: Record<NarrationState, string> = { working: "bg-primary-text", stuck: "bg-warning", waiting: "bg-warning", done: "bg-success" };

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function StateDot({ state, live }: { state: NarrationState; live: boolean }) {
  return (
    <span aria-hidden className="relative flex size-2.5 shrink-0 items-center justify-center">
      {live && state === "working" ? <span className={cn("absolute inline-flex size-full rounded-full opacity-60 motion-safe:animate-ping", DOT[state])} /> : null}
      <span className={cn("relative inline-flex size-2 rounded-full", DOT[state])} />
    </span>
  );
}

/** Whether the latest entry needs a person's eye: the pill carries a flag so it is not missed while collapsed. */
function needsEye(entry: NarrationEntry): boolean {
  return entry.watch !== null || entry.state === "stuck" || entry.state === "waiting";
}

function TimelineEntry({ entry, latest, last }: { entry: NarrationEntry; latest: boolean; last: boolean }) {
  return (
    <li className="relative flex gap-3 pb-5 last:pb-1" data-testid="narration-entry" data-state={entry.state}>
      <div className="flex w-2.5 shrink-0 flex-col items-center pt-1.5">
        <StateDot state={entry.state} live={latest && !entry.final} />
        {last ? null : <span aria-hidden className="mt-1.5 w-px flex-1 bg-hairline" />}
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-meta text-muted-foreground">
          <span className={cn("font-medium", latest ? "text-foreground" : "")}>{LABEL[entry.state]}</span>
          <span aria-hidden> · </span>
          <time dateTime={new Date(entry.at).toISOString()}>{clock(entry.at)}</time>
        </p>
        <p className={cn("text-ui leading-6 text-foreground", latest ? "" : "text-foreground/80")}>{entry.now}</p>
        {entry.steps.length ? (
          <ul className="space-y-1 text-meta text-muted-foreground">
            {entry.steps.map(step => <li key={step} className="flex gap-2"><span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/60" /><span>{step}</span></li>)}
          </ul>
        ) : null}
        {entry.decided.length ? (
          <div className="rounded-lg bg-surface-1 px-3 py-2 ring-1 ring-inset ring-white/5">
            <p className="text-meta font-medium text-muted-foreground">Decided without you</p>
            <ul className="mt-1 space-y-1 text-meta text-foreground">{entry.decided.map(item => <li key={item}>{item}</li>)}</ul>
          </div>
        ) : null}
        {entry.checked ? (
          <p className="flex gap-2 text-meta text-muted-foreground">
            <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
            <span><span className="font-medium text-foreground">Checked</span> {entry.checked}</span>
          </p>
        ) : null}
        {entry.watch ? (
          <div role="note" className="flex gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-meta text-foreground">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span>{entry.watch}</span>
          </div>
        ) : null}
      </div>
    </li>
  );
}

function NarrationSheet({ narration, open, onOpenChange }: { narration: NarrationData; open: boolean; onOpenChange: (open: boolean) => void }) {
  const end = useRef<HTMLDivElement>(null);
  const { entries, ask } = narration;
  // Newest sits at the bottom, like the chat: opening lands on it and the earlier updates are a scroll up.
  useEffect(() => {
    if (!open) return;
    // The sheet slides in from below, so its scroller has no height on the first frame: wait for layout, then jump.
    const frame = requestAnimationFrame(() => end.current?.scrollIntoView({ block: "end" }));
    const settled = window.setTimeout(() => end.current?.scrollIntoView({ block: "end" }), 450);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settled);
    };
  }, [open, entries.length, ask?.at]);
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} title="What the agent is doing" description={narration.project || undefined} testId="narration-sheet">
      <ol className="pt-1" aria-label="Summaries, oldest first">
        {entries.map((entry, index) => <TimelineEntry key={entry.at} entry={entry} latest={index === entries.length - 1} last={index === entries.length - 1 && !ask} />)}
      </ol>
      {ask ? (
        <section className="mb-2 space-y-1.5 rounded-xl bg-surface-1 px-3.5 py-3 ring-1 ring-inset ring-white/5" data-testid="narration-ask">
          <p className="flex items-center gap-2 text-meta font-medium text-muted-foreground"><CircleHelpIcon aria-hidden className="size-3.5" />You asked</p>
          <p className="text-meta text-muted-foreground">{ask.question}</p>
          <p className="whitespace-pre-wrap text-ui leading-6 text-foreground">{ask.text}</p>
        </section>
      ) : null}
      <div ref={end} aria-hidden className="h-2" />
    </BottomSheet>
  );
}

/**
 * The agent's running summary, docked above the composer as one quiet card:
 * state, one sentence, a flag when something needs a look. Tapping opens the
 * full timeline, newest last. It replaces the raw extension widget row.
 */
export function NarrationCard({ narration, onDismiss }: { narration: NarrationData; onDismiss?: () => void }) {
  const [open, setOpen] = useState(false);
  const latest = narration.entries[narration.entries.length - 1]!;
  const earlier = narration.entries.length - 1;
  return (
    <>
      <div className="relative" data-testid="narration-card" data-state={latest.state}>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          aria-label={`${LABEL[latest.state]}: ${latest.now}. Open summary history`}
          className="flex w-full min-w-0 items-start gap-3 rounded-xl bg-surface-2 py-2.5 pl-3.5 pr-11 text-left shadow-[var(--shadow-float)] outline-none ring-1 ring-inset ring-white/10 transition-colors duration-[var(--dur-fast)] active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="mt-1.5"><StateDot state={latest.state} live={!latest.final} /></span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-meta text-muted-foreground">
              <span className="font-medium text-foreground">{LABEL[latest.state]}</span>
              <span aria-hidden>·</span>
              <span>{clock(latest.at)}</span>
              {needsEye(latest) ? <TriangleAlertIcon aria-hidden className="size-3.5 text-warning" /> : null}
              {earlier > 0 ? <span className="ml-auto flex items-center gap-0.5 pr-1"><ChevronUpIcon aria-hidden className="size-3.5" />{earlier} earlier</span> : null}
            </span>
            <span className="mt-0.5 line-clamp-2 block text-meta leading-5 text-foreground">{latest.now}</span>
          </span>
        </button>
        {onDismiss ? (
          <button
            type="button"
            aria-label="Hide summary"
            onClick={onDismiss}
            className="absolute right-1.5 top-1.5 flex size-8 items-center justify-center rounded-full text-muted-foreground outline-none active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon aria-hidden className="size-4" />
          </button>
        ) : null}
      </div>
      <NarrationSheet narration={narration} open={open} onOpenChange={setOpen} />
    </>
  );
}
