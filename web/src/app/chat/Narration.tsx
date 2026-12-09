import { CheckIcon, MinusIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { cn } from "@/lib/utils";
import {
  narrationProgress,
  narrationSince,
  type Narration as NarrationData,
  type NarrationBrief,
  type NarrationCheck,
  type NarrationEntry,
  type NarrationStage,
} from "../../runtime/narration";
import { showToast } from "../Notices";
import { useWorkspaceHost } from "../tools/workspace-host";
import { BottomSheet } from "../ui/Sheet";

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/**
 * Whether the narrator has anything worth the reader's space above the
 * composer. A finished run hands over to the agent's reply and the recap note
 * in the transcript, so the pill leaves; a question or a stall keeps it.
 */
export function narrationVisible(narration: NarrationData): boolean {
  const b = narration.brief;
  if (!b) return !narration.entries.at(-1)?.final;
  if (b.needsYou || b.state === "stuck") return true;
  return !narration.final && b.state !== "done";
}

// ── Shared pieces ────────────────────────────────────────────────────────────

const PILL = cn(
  "relative flex h-8 w-fit min-w-0 max-w-full items-center gap-2 rounded-full pl-3 pr-3.5 text-left text-meta outline-none",
  "shadow-[var(--shadow-float)] ring-1 ring-inset transition-colors duration-[var(--dur-fast)] motion-reduce:transition-none",
  // A 32px pill with a 44px touch area.
  "after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring",
);
const PILL_QUIET = "bg-surface-2 text-muted-foreground ring-hairline active:bg-surface-3";
const PILL_WARN = "bg-warning-tint text-foreground ring-warning/30 active:bg-warning-tint/80";

/** Stage progress as a row of short bars: done, the one in hand (breathing while live), still to do. */
function Segments({ stages, live }: { stages: NarrationStage[]; live: boolean }) {
  const shown = stages.filter(s => s.status !== "dropped");
  if (shown.length < 2) return null;
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-[3px]" data-testid="narration-segments">
      {shown.map((s, i) => (
        <span
          key={i}
          className={cn(
            "h-1 w-2.5 rounded-full",
            s.status === "done" && "bg-foreground/55",
            s.status === "active" && cn("bg-foreground", live && "animate-pulse motion-reduce:animate-none"),
            s.status === "todo" && "bg-foreground/15",
          )}
        />
      ))}
    </span>
  );
}

function NewDot({ label }: { label?: string }) {
  return <span aria-label={label} role={label ? "img" : undefined} aria-hidden={label ? undefined : true} className="inline-block size-1.5 shrink-0 rounded-full bg-warning" />;
}

function Label({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-2 flex min-h-6 items-center justify-between gap-3">
      <h3 className="text-meta font-medium text-muted-foreground">{children}</h3>
      {action}
    </div>
  );
}

/** A small text button with a full-size touch area. */
function TextAction({ children, onClick, testId }: { children: ReactNode; onClick: () => void; testId?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="relative shrink-0 rounded text-meta font-medium text-muted-foreground outline-none after:absolute after:-inset-x-2 after:-inset-y-3 after:content-[''] active:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </button>
  );
}

// ── Older narrators: a timeline of summaries ────────────────────────────────

function TimelineSheet({ narration, open, onOpenChange }: { narration: NarrationData; open: boolean; onOpenChange: (open: boolean) => void }) {
  const entries = [...narration.entries].reverse();
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} title="What's going on" description={narration.project || undefined} testId="narration-sheet">
      <ol className="space-y-5 pb-3 pt-1">
        {entries.map((entry: NarrationEntry, i) => (
          <li key={`${entry.at}-${i}`} data-testid="narration-entry" data-state={entry.state} className="space-y-1">
            <p className="text-meta text-muted-foreground"><time dateTime={new Date(entry.at).toISOString()}>{clock(entry.at)}</time></p>
            <p className={cn("text-ui leading-6", i === 0 ? "text-foreground" : "text-foreground/75")}>{entry.now}</p>
            {entry.decided.length ? <p className="text-meta text-muted-foreground">Decided: {entry.decided.join("; ")}</p> : null}
            {entry.checked ? <p className="text-meta text-muted-foreground">Checked: {entry.checked}</p> : null}
          </li>
        ))}
      </ol>
    </BottomSheet>
  );
}

function TimelinePill({ narration }: { narration: NarrationData }) {
  const [open, setOpen] = useState(false);
  const latest = narration.entries.at(-1);
  if (!latest) return null;
  const warn = latest.state === "waiting" || latest.state === "stuck";
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={`${latest.now}. Open the summary`} className={cn(PILL, warn ? PILL_WARN : PILL_QUIET)} data-testid="narration-card" data-state={latest.state}>
        {warn ? <NewDot /> : null}
        <span className="min-w-0 truncate">{latest.now}</span>
      </button>
      <TimelineSheet narration={narration} open={open} onOpenChange={setOpen} />
    </>
  );
}

// ── The brief ────────────────────────────────────────────────────────────────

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
    // Storage full or blocked: the new-item dots just stay as they are.
  }
}

function StageMark({ status }: { status: NarrationStage["status"] }) {
  if (status === "done") return <span className="flex size-4 items-center justify-center rounded-full bg-foreground/12"><CheckIcon aria-hidden className="size-2.5 text-foreground/70" strokeWidth={3} /></span>;
  if (status === "active") return <span className="flex size-4 items-center justify-center rounded-full ring-[1.5px] ring-inset ring-foreground"><span className="size-1.5 rounded-full bg-foreground" /></span>;
  if (status === "dropped") return <span className="flex size-4 items-center justify-center"><MinusIcon aria-hidden className="size-3 text-muted-foreground" /></span>;
  return <span className="block size-4 rounded-full ring-1 ring-inset ring-foreground/25" />;
}

const STAGE_LABEL: Record<NarrationStage["status"], string> = { done: "Done", active: "In progress", todo: "To do", dropped: "Dropped" };

function CheckMark({ result }: { result: NarrationCheck["result"] }) {
  if (result === "pass") return <CheckIcon aria-label="Passed" className="mt-[3px] size-3.5 shrink-0 text-success" strokeWidth={2.5} />;
  if (result === "fail") return <XIcon aria-label="Failed" className="mt-[3px] size-3.5 shrink-0 text-danger" strokeWidth={2.5} />;
  return <TriangleAlertIcon aria-label="Partly" className="mt-[3px] size-3.5 shrink-0 text-warning" />;
}

function lower(text: string): string {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

function BriefSheet({ narration, b, seenAt, open, onOpenChange }: { narration: NarrationData; b: NarrationBrief; seenAt: number; open: boolean; onOpenChange: (open: boolean) => void }) {
  const host = useWorkspaceHost();
  const decisions = [...b.decisions].reverse();
  const checks = [...b.checks].reverse();
  const p = narrationProgress(b);
  const live = !narration.final && b.state !== "done";
  const steer = (text: string) => {
    const placed = host && narration.session ? host.controller.prepareEditorDraft(narration.session, text) : false;
    if (!placed) {
      showToast("Open this conversation to steer it.", "info");
      return;
    }
    onOpenChange(false);
  };
  const isNew = (at: number) => seenAt > 0 && at > seenAt;
  const description = [narration.project, `as of ${clock(b.updatedAt)}`].filter(Boolean).join(" · ");
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} title="What's going on" description={description} testId="narration-sheet">
      <div className="space-y-7 pb-4 pt-1">
        {b.needsYou ? (
          <div role="note" className="rounded-2xl bg-warning-tint px-4 py-3" data-testid="narration-needs-you">
            <p className="text-meta font-medium text-warning">Needs you</p>
            <p className="mt-1 text-ui leading-6 text-foreground">{b.needsYou}</p>
          </div>
        ) : null}
        {b.drift ? (
          <div role="note" className="rounded-2xl bg-surface-2 px-4 py-3" data-testid="narration-drift">
            <p className="text-meta font-medium text-warning">Off course?</p>
            <p className="mt-1 text-ui leading-6 text-foreground">{b.drift}</p>
          </div>
        ) : null}

        <section>
          <Label>Goal</Label>
          <p className="text-ui leading-6 text-foreground">{b.goal}</p>
        </section>

        <section data-testid="narration-stages">
          <Label action={p.total > 1 ? <span className="text-meta text-muted-foreground">{p.done} of {p.total} done</span> : undefined}>Progress</Label>
          <ol className="space-y-3">
            {b.stages.map((s, i) => (
              <li key={`${i}-${s.text}`} className="flex gap-3" data-status={s.status}>
                <span className="mt-[3px]" title={STAGE_LABEL[s.status]}><StageMark status={s.status} /></span>
                <div className="min-w-0 flex-1">
                  <p className={cn("text-ui leading-6", s.status === "active" ? "font-medium text-foreground" : s.status === "done" ? "text-foreground/70" : "text-muted-foreground", s.status === "dropped" && "line-through")}>
                    <span className="sr-only">{STAGE_LABEL[s.status]}: </span>{s.text}
                  </p>
                  {s.status === "active" ? <p className="mt-0.5 text-meta leading-5 text-muted-foreground" data-testid="narration-now">{b.now}</p> : null}
                </div>
              </li>
            ))}
          </ol>
          {p.active ? null : <p className="mt-3 text-meta leading-5 text-muted-foreground" data-testid="narration-now">{live ? "Now: " : ""}{b.now}</p>}
        </section>

        {b.approach ? (
          <section>
            <Label action={<TextAction testId="narration-redirect" onClick={() => steer(`Change of approach. Rather than: ${b.approach}\nInstead, `)}>Redirect</TextAction>}>Approach</Label>
            <p className="text-ui leading-6 text-muted-foreground">{b.approach}</p>
          </section>
        ) : null}

        {decisions.length ? (
          <section data-testid="narration-decisions">
            <Label>Decided without you</Label>
            <ul className="space-y-4">
              {decisions.map((d, i) => (
                <li key={`${d.at}-${i}`} className="flex items-start gap-3" data-testid="narration-decision" data-new={isNew(d.at) || undefined}>
                  <div className="min-w-0 flex-1">
                    <p className="flex items-baseline gap-2 text-ui leading-6 text-foreground">
                      {isNew(d.at) ? <span className="relative -top-px"><NewDot label="New" /></span> : null}
                      <span>{d.chose}</span>
                    </p>
                    {d.over ? <p className="text-meta leading-5 text-muted-foreground">instead of {lower(d.over)}</p> : null}
                  </div>
                  <span className="pt-0.5"><TextAction testId="narration-change" onClick={() => steer(`About your decision: "${d.chose}". Instead, `)}>Change</TextAction></span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section data-testid="narration-checks">
          <Label>Checked</Label>
          {checks.length ? (
            <ul className="space-y-3">
              {checks.map((c, i) => (
                <li key={`${c.at}-${i}`} className="flex gap-2.5" data-result={c.result}>
                  <CheckMark result={c.result} />
                  <div className="min-w-0 flex-1">
                    <p className="text-ui leading-6 text-foreground">{c.what}</p>
                    {c.detail ? <p className="line-clamp-2 text-meta leading-5 text-muted-foreground">{c.detail}</p> : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-ui leading-6 text-muted-foreground">No tests, builds or live checks yet.</p>
          )}
        </section>
      </div>
    </BottomSheet>
  );
}

function BriefPill({ narration, b }: { narration: NarrationData; b: NarrationBrief }) {
  const [open, setOpen] = useState(false);
  const key = narration.session ?? narration.project;
  const [seenAt, setSeenAt] = useState(() => readSeen(key));
  // The sheet marks what is new against the moment the reader last looked; that moment moves up on close.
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
  const p = narrationProgress(b);
  const live = !narration.final && b.state !== "done";
  const fresh = narrationSince(b, seenAt);
  const unseen = seenAt > 0 && fresh.decisions + fresh.failed > 0;
  const needs = b.needsYou !== null;
  const stuck = !needs && b.state === "stuck";
  const where = p.active?.text ?? b.now;
  const text = needs ? b.needsYou! : where;
  const lead = needs ? "Needs you" : stuck ? "Stuck" : null;
  const spoken = [
    lead,
    !lead && p.active && p.total > 1 ? `Stage ${p.index + 1} of ${p.total}` : null,
    text,
    unseen ? `${fresh.decisions + fresh.failed} new` : null,
  ].filter(Boolean).join(". ");
  return (
    <>
      <button
        type="button"
        onClick={() => onOpenChange(true)}
        aria-haspopup="dialog"
        aria-label={`${spoken}. Open what's going on`}
        className={cn(PILL, needs || stuck ? PILL_WARN : PILL_QUIET)}
        data-testid="narration-card"
        data-state={needs ? "waiting" : b.state}
      >
        {needs || stuck ? <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" /> : <Segments stages={b.stages} live={live} />}
        {lead ? <span className="shrink-0 font-medium text-warning">{lead}</span> : null}
        <span className={cn("min-w-0 truncate", needs || stuck ? "text-foreground" : "text-foreground/90")}>{text}</span>
        {unseen && !needs ? <span data-testid="narration-new" className="flex"><NewDot /></span> : null}
      </button>
      <BriefSheet narration={narration} b={b} seenAt={sheetSeenAt} open={open} onOpenChange={onOpenChange} />
    </>
  );
}

/**
 * The narrator above the composer: one quiet pill with the stage the agent is
 * on, or what it needs from the reader. Tapping opens what's going on (goal,
 * progress with what it is doing now, approach, decisions made without the
 * reader, checks run) with one-tap steering. It replaces the raw extension
 * widget row, and stays away once a run has finished cleanly.
 */
export function NarrationCard({ narration }: { narration: NarrationData }) {
  if (!narrationVisible(narration)) return null;
  return narration.brief ? <BriefPill narration={narration} b={narration.brief} /> : <TimelinePill narration={narration} />;
}
