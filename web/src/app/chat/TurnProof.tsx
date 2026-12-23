import { ChevronRightIcon, CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CircleXIcon, type LucideIcon } from "lucide-react";
import { useState, type RefObject } from "react";

import { ToolDetail } from "@/app/parts/ToolSheet";
import { checksLine, checkWords, type Check, type CheckResult, type ChecksTone, type TurnChecks } from "@/domain/checks";
import { cn } from "@/lib/utils";
import { useHeld } from "./under-reply";

const TONES: Readonly<Record<ChecksTone, [LucideIcon, string]>> = {
  good: [CircleCheckIcon, "text-success"], bad: [CircleXIcon, "text-danger"], unsure: [CircleAlertIcon, "text-warning"], none: [CircleDashedIcon, "text-tertiary"],
};
const RESULTS: Readonly<Record<CheckResult, ChecksTone>> = { passed: "good", failed: "bad", running: "none", unfinished: "unsure", unknown: "unsure" };

interface TurnProofProps {
  session: string;
  /** Null when only a part of the turn is known, and a part proves nothing. */
  checks: TurnChecks | null;
  /** The rest of the turn is being read. */
  waiting: boolean;
  place: RefObject<Element | null>;
  /** Stopped, or failed: that nothing was checked goes without saying. */
  cutShort: boolean;
}

/** What the turn checked, by what omp recorded and not by what the reply says. */
export function TurnProof({ session, checks, waiting, place, cutShort }: TurnProofProps) {
  const [open, setOpen] = useState(false);
  // The beginning of a turn can leave memory while its end is read. Its checks do not change by that.
  const [known, setKnown] = useState(checks);
  if (checks && checks !== known) setKnown(checks);
  const shown = checks ?? (waiting ? known : null);
  const held = useHeld(place, waiting);
  const line = shown && checksLine(shown);
  if (!line || line.tone === "none" && cutShort) return held ? <div aria-hidden className="min-h-11" data-testid="turn-checks-place" /> : null;
  const [Icon, colour] = TONES[line.tone];
  const text = (
    <>
      <Icon aria-hidden className={cn("size-4 shrink-0", colour)} />
      <span className="min-w-0 truncate">{line.text}</span>
    </>
  );
  if (!shown.checks.length) {
    return <p className="flex min-h-11 items-center gap-2 text-ui text-muted-foreground" data-testid="turn-checks">{text}</p>;
  }
  return (
    <div className="min-w-0" data-testid="turn-checks">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        data-testid="turn-checks-toggle"
        className="press-bounce flex min-h-11 max-w-full items-center gap-2 rounded-md text-left text-ui text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {text}
        <ChevronRightIcon aria-hidden className={cn("size-4 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
      </button>
      {open ? (
        <ul className="disclosure mb-2 min-w-0 overflow-hidden rounded-[var(--radius-lg)] border border-hairline bg-surface-1">
          {shown.checks.map((check) => <CheckRow key={check.key} session={session} check={check} />)}
        </ul>
      ) : null}
    </div>
  );
}

function CheckRow({ session, check }: { session: string; check: Check }) {
  const [open, setOpen] = useState(false);
  const [Icon, colour] = TONES[check.stale && check.result === "passed" ? "unsure" : RESULTS[check.result]];
  const { result, stale } = checkWords(check);
  return (
    <li className="border-b border-hairline last:border-b-0" data-testid="turn-check">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-14 w-full min-w-0 items-start gap-3 px-3 py-2.5 text-left outline-none transition-colors duration-[var(--dur-fast)] active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", colour)} />
        <span className="min-w-0 flex-1">
          <span className={cn("block font-mono text-code text-foreground", open ? "break-words" : "truncate")}>{check.command}</span>
          <span className="block text-meta text-muted-foreground">{check.folder ? `${result} · in ${check.folder}` : result}</span>
          {stale ? <span className="block text-meta text-warning">{stale}</span> : null}
        </span>
        <ChevronRightIcon aria-hidden className={cn("mt-0.5 size-4 shrink-0 text-tertiary transition-transform motion-reduce:transition-none", open && "rotate-90")} />
      </button>
      {open ? <div className="disclosure min-w-0 px-3 pb-3"><ToolDetail part={check.part} sessionPath={session} live={check.result === "running"} /></div> : null}
    </li>
  );
}
