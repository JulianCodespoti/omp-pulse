import { BookmarkCheckIcon, BookmarkIcon, BookmarkXIcon } from "lucide-react";
import { useState, type JSX, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { useDirector } from "./DirectorScope";
import { dotInkStyle } from "./director-state";
import type { UiToolPart } from "./DotActionCard";
import { RuleSheet } from "./RuleSheet";
import { TextAction } from "./TextAction";
import { undoChange, useDirectorMemory, useMemoryChange, type DirectorRule } from "./knowledge";

/** What an unanswered suggestion offers, the same wherever it is shown. */
export function SuggestionActions({ rule, onEdit, children }: { rule: DirectorRule; onEdit: () => void; children?: ReactNode }): JSX.Element {
  const { busy, change } = useMemoryChange();
  const answer = (action: "keep" | "dismiss") => {
    haptic("light");
    void change({ action, id: rule.id, seen: rule.seq });
  };
  return (
    <div className="flex items-center gap-5">
      <TextAction tone="accent" data-testid="rule-keep" disabled={busy} onClick={() => answer("keep")}>Remember</TextAction>
      <TextAction data-testid="rule-edit" disabled={busy} onClick={onEdit}>Edit</TextAction>
      <TextAction data-testid="rule-dismiss" disabled={busy} onClick={() => answer("dismiss")}>Dismiss</TextAction>
      {children}
    </div>
  );
}

/**
 * Something Director remembered, suggests remembering, or forgot. It shows the
 * rule as it is now, not as it was when this was said: answered in the list or
 * on another device, the card says so instead of asking again.
 */
export function MemoryCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const director = useDirector();
  const memory = useDirectorMemory();
  const { busy, change } = useMemoryChange();
  const [editing, setEditing] = useState(false);

  const said = /^(r\d+) \w+ \(version (\d+)\)/.exec(part.output ?? "");
  const rule = said ? memory.data?.rules.find((known) => known.id === said[1]) : undefined;
  const args = (part.args ?? {}) as { text?: unknown };
  const text = rule?.text ?? (typeof args.text === "string" ? args.text : "");
  const failed = part.state === "error";
  // Only the change this card is about can be taken back from it.
  const newest = rule !== undefined && rule.seq === Number(said?.[2]);

  const [Icon, label] = failed
    ? [BookmarkXIcon, "Nothing was saved"]
    : !rule
      ? [BookmarkIcon, live && !part.output ? "Remembering" : "Rule"]
      : ({
          active: [BookmarkCheckIcon, "Remembered"],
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
        className={cn("mt-1.5 size-4 shrink-0", failed ? "text-danger" : "text-tertiary")}
        style={over || failed || !rule ? undefined : dotInkStyle(director?.accent)}
        strokeWidth={1.75}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-7 items-center gap-5">
          <p className={cn("min-w-0 flex-1 text-[13px]", failed ? "text-danger" : "text-tertiary")}>{label}</p>
          {rule?.state === "active" ? <TextAction className="text-tertiary" onClick={() => setEditing(true)}>Edit</TextAction> : null}
          {newest && rule?.state !== "suggested" ? (
            <TextAction data-testid="rule-undo" className="text-tertiary" disabled={busy} onClick={() => { haptic("light"); void change(undoChange(memory.data, rule)); }}>Undo</TextAction>
          ) : null}
        </div>
        {text ? <p className={cn("break-words text-ui text-foreground", over && "text-tertiary line-through")}>{text}</p> : null}
        {rule?.when && !over ? <p className="mt-1 break-words text-meta text-tertiary">{rule.when}</p> : null}
        {rule?.state === "suggested" ? <div className="mt-1.5"><SuggestionActions rule={rule} onEdit={() => setEditing(true)} /></div> : null}
      </div>
      {editing && rule ? <RuleSheet rule={rule} memory={memory.data} onClose={() => setEditing(false)} /> : null}
    </section>
  );
}
