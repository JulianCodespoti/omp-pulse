import { BookmarkCheckIcon, BookmarkIcon, BookmarkXIcon, CheckIcon, PencilLineIcon, Undo2Icon, XIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { IconAction } from "../ui/IconAction";
import type { UiToolPart } from "./DotActionCard";
import { RuleSheet } from "./RuleSheet";
import { scopeLabel, undoChange, useDirectorMemory, useMemoryChange, type DirectorRule } from "./knowledge";

/**
 * A rule waiting for a yes, the same wherever it is shown. A tap on it opens
 * the rest: when it applies, the reader's words behind it and the reason.
 */
export function Suggestion({ rule, onEdit }: { rule: DirectorRule; onEdit: () => void }): JSX.Element {
  const { busy, change } = useMemoryChange();
  const [whole, setWhole] = useState(false);
  const answer = (action: "keep" | "dismiss") => {
    haptic("light");
    void change({ action, id: rule.id, seen: rule.seq });
  };
  return (
    <div data-testid="rule-suggestion" className="min-w-0">
      <button
        type="button"
        aria-expanded={whole}
        onClick={() => setWhole((is) => !is)}
        className="-my-[3px] flex min-h-11 w-full flex-col justify-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="break-words text-row font-medium text-foreground [overflow-wrap:anywhere]">{rule.text}</span>
        {rule.when ? <span className="break-words text-note text-tertiary">{rule.when}</span> : null}
        {rule.quote ? <span className={cn("border-l-2 border-primary-text/50 pl-3 text-note text-muted-foreground [overflow-wrap:anywhere]", !whole && "line-clamp-2")}>“{rule.quote}”</span> : null}
        {whole && rule.why ? <span className="break-words text-meta text-tertiary">{rule.why}</span> : null}
      </button>
      <div className="mt-4 flex min-h-8 items-center gap-3">
        <p className="min-w-0 flex-1 break-words text-meta text-muted-foreground">{scopeLabel(rule)}</p>
        <IconAction Icon={XIcon} label="Dismiss" data-testid="rule-dismiss" disabled={busy} onClick={() => answer("dismiss")} />
        <IconAction Icon={PencilLineIcon} label="Edit" data-testid="rule-edit" disabled={busy} onClick={onEdit} />
        <IconAction Icon={CheckIcon} label="Remember" tone="accent" className="bg-primary-tint hover:bg-primary-text/25" data-testid="rule-keep" disabled={busy} onClick={() => answer("keep")} />
      </div>
    </div>
  );
}

/**
 * Something Director remembered, suggests remembering, or forgot. It shows the
 * rule as it is now, not as it was when this was said: answered in the list or
 * on another device, the card says so instead of asking again.
 */
export function MemoryCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const memory = useDirectorMemory();
  const { busy, change } = useMemoryChange();
  const [editing, setEditing] = useState(false);

  const said = /^(r\d+) \w+ \(version (\d+)\)/.exec(part.output ?? "");
  const rule = said ? memory.data?.rules.find((known) => known.id === said[1]) : undefined;
  const args = (part.args ?? {}) as { text?: unknown };
  const text = rule?.text ?? (typeof args.text === "string" ? args.text : "");
  const failed = !rule && part.state === "error";
  // Only the change this card is about can be taken back from it.
  const newest = rule !== undefined && rule.seq === Number(said?.[2]);

  const [Icon, label] = failed
    ? [BookmarkXIcon, "Not saved"]
    : !rule
      ? [BookmarkIcon, live && part.state === "running" ? "Suggesting a rule" : "Rule"]
      : ({
          active: [BookmarkCheckIcon, rule.needsCheck ? "Needs confirmation" : "Remembered"],
          suggested: [BookmarkIcon, "Remember this?"],
          dismissed: [BookmarkXIcon, "Not remembered"],
          removed: [BookmarkXIcon, "Forgotten"],
        } as const)[rule.state];
  const over = rule?.state === "dismissed" || rule?.state === "removed";
  return (
    <section
      data-testid="director-memory-card"
      data-state={failed ? "error" : rule?.state}
      aria-label={label}
      className="my-3 flex min-w-0 gap-2.5"
    >
      <Icon
        aria-hidden
        className={cn("mt-0.5 size-4 shrink-0", failed ? "text-danger" : over || !rule ? "text-tertiary" : "text-primary-text")}
        strokeWidth={1.75}
      />
      <div className="min-w-0 flex-1">
        {failed ? <p className="break-words text-note text-danger">Not saved{part.output ? `: ${part.output}` : ""}</p> : null}
        {rule?.state === "suggested" ? <Suggestion rule={rule} onEdit={() => setEditing(true)} /> : (
          <div className="-mr-1.5 flex min-w-0 items-start gap-3">
            <p className={cn("min-w-0 flex-1 break-words text-ui text-foreground", (over || failed) && "text-tertiary", over && "line-through")}>{text || (failed ? null : label)}{rule?.needsCheck ? <span className="block text-meta text-muted-foreground">Paused · confirm in Rules</span> : null}</p>
            {rule?.state === "active" ? <IconAction Icon={PencilLineIcon} label="Edit" className="-my-1.5" onClick={() => setEditing(true)} /> : null}
            {newest ? (
              <IconAction Icon={Undo2Icon} label="Undo" className="-my-1.5" data-testid="rule-undo" disabled={busy} onClick={() => { haptic("light"); void change(undoChange(memory.data, rule)); }} />
            ) : null}
          </div>
        )}
      </div>
      {editing && rule ? <RuleSheet rule={rule} memory={memory.data} onClose={() => setEditing(false)} /> : null}
    </section>
  );
}
