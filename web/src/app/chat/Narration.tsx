import { CheckIcon, ChevronUpIcon, CircleDotIcon, CircleHelpIcon, CircleIcon, MinusIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  narrationProgress,
  narrationSince,
  type Narration as NarrationData,
  type NarrationBrief,
  type NarrationCheck,
  type NarrationEntry,
  type NarrationStage,
  type NarrationState,
} from "../../runtime/narration";
import { showToast } from "../Notices";
import { useWorkspaceHost } from "../tools/workspace-host";
import { BottomSheet } from "../ui/Sheet";
import { StatusDot, StatusRing } from "../ui/Status";

const LABEL: Record<NarrationState, string> = { working: "Working", stuck: "Stuck", waiting: "Needs you", done: "Done" };

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function StateDot({ state, live }: { state: NarrationState; live: boolean }) {
  if (live && state === "working") return <StatusRing />;
  const tone = state === "working" ? "running" : state === "done" ? "success" : "warning";
  return <StatusDot tone={tone} size={8} />;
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
          <div className="rounded-lg border border-hairline bg-surface-2 px-3 py-2">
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
          <div role="note" className="flex gap-2 rounded-lg bg-warning-tint px-3 py-2 text-meta text-foreground">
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
        <section className="mb-2 space-y-1.5 rounded-lg border border-hairline bg-surface-2 px-3.5 py-3" data-testid="narration-ask">
          <p className="flex items-center gap-2 text-meta font-medium text-muted-foreground"><CircleHelpIcon aria-hidden className="size-3.5" />You asked</p>
          <p className="text-meta text-muted-foreground">{ask.question}</p>
          <p className="whitespace-pre-wrap text-ui leading-6 text-foreground">{ask.text}</p>
        </section>
      ) : null}
      <div ref={end} aria-hidden className="h-2" />
    </BottomSheet>
  );
}

/** An older narrator's running summary: a timeline of updates, newest last. */
function TimelineCard({ narration, onDismiss }: { narration: NarrationData; onDismiss?: () => void }) {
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
          className="flex w-full min-w-0 items-start gap-3 rounded-xl bg-surface-2 py-2.5 pl-3.5 pr-11 text-left shadow-[var(--shadow-composer)] outline-none ring-1 ring-inset ring-hairline transition-colors duration-[var(--dur-fast)] active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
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
            className="absolute right-1.5 top-1.5 flex size-8 items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon aria-hidden className="size-4" />
          </button>
        ) : null}
      </div>
      <NarrationSheet narration={narration} open={open} onOpenChange={setOpen} />
    </>
  );
}

// ── Brief ────────────────────────────────────────────────────────────────────

const SEEN_PREFIX = "narration-seen:";

/** When the reader last opened this session's brief; 0 if never. Kept per device. */
function readSeen(key: string): number {
  try {
    const value = Number(localStorage.getItem(SEEN_PREFIX + key));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function writeSeen(key: string, at: number): void {
  try {
    localStorage.setItem(SEEN_PREFIX + key, String(at));
  } catch {
    // Storage full or blocked: the "new" counts just stay as they are.
  }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function sinceText(b: NarrationBrief, seenAt: number): string | null {
  const since = narrationSince(b, seenAt);
  const parts = [
    since.decisions ? `${plural(since.decisions, "new decision")}` : "",
    since.checks ? `${plural(since.checks, "check")} run${since.failed ? ` (${since.failed} failed)` : ""}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function headline(b: NarrationBrief, final: boolean): string {
  if (b.needsYou) return "Needs you";
  if (final || b.state === "done") return "Done";
  if (b.state === "stuck") return "Stuck";
  const p = narrationProgress(b);
  return p.active && p.total > 1 ? `${p.index + 1}/${p.total} · ${p.active.text}` : p.active ? p.active.text : LABEL[b.state];
}

function StageIcon({ status }: { status: NarrationStage["status"] }) {
  if (status === "done") return <CheckIcon aria-hidden className="size-3.5 text-success" />;
  if (status === "active") return <CircleDotIcon aria-hidden className="size-3.5 text-foreground" />;
  if (status === "dropped") return <MinusIcon aria-hidden className="size-3.5 text-muted-foreground" />;
  return <CircleIcon aria-hidden className="size-3.5 text-muted-foreground/60" />;
}

function CheckMark({ result }: { result: NarrationCheck["result"] }) {
  if (result === "pass") return <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />;
  if (result === "fail") return <XIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-danger" />;
  return <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />;
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="space-y-1.5 border-t border-hairline pt-3 first:border-t-0 first:pt-0">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h3 className="text-meta font-medium text-muted-foreground">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function BriefSheet({ narration, b, seenAt, open, onOpenChange }: { narration: NarrationData; b: NarrationBrief; seenAt: number; open: boolean; onOpenChange: (open: boolean) => void }) {
  const host = useWorkspaceHost();
  const since = seenAt > 0 ? sinceText(b, seenAt) : null;
  const decisions = [...b.decisions].reverse();
  const checks = [...b.checks].reverse();
  const steer = (text: string) => {
    const placed = host && narration.session ? host.controller.prepareEditorDraft(narration.session, text) : false;
    if (!placed) {
      showToast("Open this conversation to steer it.", "info");
      return;
    }
    onOpenChange(false);
  };
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} title="What the agent is doing" description={narration.project || undefined} testId="narration-sheet">
      <div className="space-y-4 pb-3 pt-1">
        {since ? (
          <p className="text-meta text-muted-foreground" data-testid="narration-since">
            Since you looked at {clock(seenAt)}: {since}
          </p>
        ) : null}
        {b.needsYou ? (
          <div role="note" className="flex gap-2 rounded-lg bg-warning-tint px-3 py-2.5 text-ui leading-6 text-foreground" data-testid="narration-needs-you">
            <TriangleAlertIcon aria-hidden className="mt-1 size-4 shrink-0 text-warning" />
            <span><span className="font-medium">Needs you.</span> {b.needsYou}</span>
          </div>
        ) : null}
        {b.drift ? (
          <div role="note" className="flex gap-2 rounded-lg border border-warning/40 px-3 py-2 text-meta text-foreground" data-testid="narration-drift">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span><span className="font-medium">Off course?</span> {b.drift}</span>
          </div>
        ) : null}
        <Section title="Goal">
          <p className="text-ui leading-6 text-foreground">{b.goal}</p>
        </Section>
        {b.approach ? (
          <Section
            title="Approach"
            action={<Button type="button" variant="ghost" size="sm" className="min-h-9 text-muted-foreground" onClick={() => steer(`Change of approach. Rather than: ${b.approach}\nInstead, `)} data-testid="narration-redirect">Redirect</Button>}
          >
            <p className="text-ui leading-6 text-foreground">{b.approach}</p>
          </Section>
        ) : null}
        <Section title={`${narration.final || b.state === "done" ? "Outcome" : "Now"} · ${clock(b.updatedAt)}`}>
          <p className="text-ui leading-6 text-foreground">{b.now}</p>
        </Section>
        {b.stages.length ? (
          <Section title="Stages">
            <ol className="space-y-1.5" aria-label="Stages, in order">
              {b.stages.map(stage => (
                <li key={stage.text} className="flex items-start gap-2.5 text-ui leading-6" data-status={stage.status}>
                  <span className="flex h-6 items-center"><StageIcon status={stage.status} /></span>
                  <span className={cn(stage.status === "active" ? "font-medium text-foreground" : stage.status === "done" ? "text-foreground/80" : "text-muted-foreground", stage.status === "dropped" && "line-through")}>{stage.text}</span>
                </li>
              ))}
            </ol>
          </Section>
        ) : null}
        <Section title="Decided without you">
          {decisions.length ? (
            <ul className="space-y-2.5">
              {decisions.map(d => (
                <li key={`${d.at}:${d.chose}`} className="flex items-start gap-2" data-testid="narration-decision">
                  <span aria-hidden className={cn("mt-2.5 size-1.5 shrink-0 rounded-full", d.at > seenAt && seenAt > 0 ? "bg-warning" : "bg-muted-foreground/50")} />
                  <span className="min-w-0 flex-1 text-ui leading-6 text-foreground">
                    {d.chose}
                    {d.over ? <span className="block text-meta leading-5 text-muted-foreground">instead of {d.over.charAt(0).toLowerCase()}{d.over.slice(1)}</span> : null}
                  </span>
                  <Button type="button" variant="ghost" size="sm" className="min-h-9 shrink-0 text-muted-foreground" onClick={() => steer(`About your decision: "${d.chose}". Instead, `)}>Change</Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-meta text-muted-foreground">Nothing yet.</p>
          )}
        </Section>
        <Section title="Checked">
          {checks.length ? (
            <ul className="space-y-1.5">
              {checks.map(c => (
                <li key={`${c.at}:${c.what}`} className="flex gap-2 text-meta leading-5" data-result={c.result}>
                  <CheckMark result={c.result} />
                  <span><span className="text-foreground">{c.what}</span>{c.detail ? <span className="text-muted-foreground">: {c.detail}</span> : null}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-meta text-muted-foreground">No tests, builds or live checks yet.</p>
          )}
        </Section>
        {narration.ask ? (
          <section className="space-y-1.5 rounded-lg border border-hairline bg-surface-2 px-3.5 py-3" data-testid="narration-ask">
            <p className="flex items-center gap-2 text-meta font-medium text-muted-foreground"><CircleHelpIcon aria-hidden className="size-3.5" />You asked</p>
            <p className="text-meta text-muted-foreground">{narration.ask.question}</p>
            <p className="whitespace-pre-wrap text-ui leading-6 text-foreground">{narration.ask.text}</p>
          </section>
        ) : null}
        {narration.paused ? <p className="text-meta text-muted-foreground">Summaries paused: {narration.paused}</p> : null}
      </div>
    </BottomSheet>
  );
}

function BriefCard({ narration, b, onDismiss }: { narration: NarrationData; b: NarrationBrief; onDismiss?: () => void }) {
  const [open, setOpen] = useState(false);
  const key = narration.session ?? narration.project;
  const [seenAt, setSeenAt] = useState(() => readSeen(key));
  // The sheet highlights what is new against the moment the reader last looked, then that moment moves up on close.
  const [sheetSeenAt, setSheetSeenAt] = useState(seenAt);
  useEffect(() => setSeenAt(readSeen(key)), [key]);
  const onOpenChange = (next: boolean) => {
    if (next) setSheetSeenAt(seenAt);
    else {
      writeSeen(key, b.updatedAt);
      setSeenAt(b.updatedAt);
    }
    setOpen(next);
  };
  const needs = b.needsYou !== null;
  const ended = narration.final || b.state === "done";
  const fresh = narrationSince(b, seenAt);
  const freshCount = fresh.decisions + fresh.failed;
  const line = needs ? b.needsYou! : b.now;
  return (
    <>
      <div className="relative" data-testid="narration-card" data-state={needs ? "waiting" : b.state}>
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          aria-haspopup="dialog"
          aria-label={`${headline(b, narration.final)}: ${line}. Open the brief`}
          className={cn(
            "flex w-full min-w-0 items-start gap-3 rounded-xl py-2.5 pl-3.5 pr-11 text-left shadow-[var(--shadow-composer)] outline-none ring-1 ring-inset transition-colors duration-[var(--dur-fast)] focus-visible:ring-2 focus-visible:ring-ring",
            needs ? "bg-warning-tint ring-warning/40 active:bg-warning-tint/80" : "bg-surface-2 ring-hairline active:bg-surface-3",
          )}
        >
          <span className="mt-1.5">{needs ? <TriangleAlertIcon aria-hidden className="size-3.5 text-warning" /> : <StateDot state={b.state} live={!ended} />}</span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5 text-meta text-muted-foreground">
              <span className="min-w-0 truncate font-medium text-foreground">{headline(b, narration.final)}</span>
              {b.drift && !needs ? <TriangleAlertIcon aria-label="May be off course" className="size-3.5 shrink-0 text-warning" /> : null}
              <span aria-hidden className="shrink-0">·</span>
              <span className="shrink-0">{clock(b.updatedAt)}</span>
              {freshCount > 0 && seenAt > 0 ? <span className="ml-auto shrink-0 rounded-full bg-surface-3 px-1.5 text-[11px] leading-5 text-foreground" data-testid="narration-new">{freshCount} new</span> : <span className="ml-auto flex shrink-0 items-center pr-1"><ChevronUpIcon aria-hidden className="size-3.5" /></span>}
            </span>
            <span className="mt-0.5 line-clamp-2 block text-meta leading-5 text-foreground">{line}</span>
          </span>
        </button>
        {onDismiss ? (
          <button
            type="button"
            aria-label="Hide summary"
            onClick={onDismiss}
            className="absolute right-1.5 top-1.5 flex size-8 items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon aria-hidden className="size-4" />
          </button>
        ) : null}
      </div>
      <BriefSheet narration={narration} b={b} seenAt={sheetSeenAt} open={open} onOpenChange={onOpenChange} />
    </>
  );
}

/**
 * The agent's running summary, docked above the composer as one quiet card.
 * With a brief: where the work is (stage n of m) and what it is doing, or
 * what it needs from the reader; tapping opens the brief (goal, approach,
 * stages, decisions made without the reader, checks run) with one-tap
 * steering. Older narrators send a timeline instead. It replaces the raw
 * extension widget row.
 */
export function NarrationCard({ narration, onDismiss }: { narration: NarrationData; onDismiss?: () => void }) {
  return narration.brief ? <BriefCard narration={narration} b={narration.brief} onDismiss={onDismiss} /> : <TimelineCard narration={narration} onDismiss={onDismiss} />;
}
