import { BookmarkCheckIcon, BookmarkIcon, BookmarkXIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { useDirector } from "./DirectorScope";
import { dotButtonStyle } from "./director-state";
import type { UiToolPart } from "./DotActionCard";
import { RuleSheet } from "./RuleSheet";
import { undoChange, useDirectorMemory, useMemoryChange, type DirectorRule } from "./knowledge";

/** The condition, reason and words behind a rule, for the card and the list. */
export function RuleGrounds({ rule, className }: { rule: DirectorRule; className?: string }): JSX.Element | null {
  if (!rule.when && !rule.quote) return null;
  return (
    <div className={cn("flex flex-col gap-1 text-meta text-muted-foreground", className)}>
      {rule.when ? <p>When: {rule.when}</p> : null}
      {rule.quote ? <p>You said: “{rule.quote}”</p> : null}
    </div>
  );
}

/** What an unanswered suggestion offers, the same wherever it is shown. */
export function SuggestionActions({ rule, onEdit }: { rule: DirectorRule; onEdit: () => void }): JSX.Element {
  const director = useDirector();
  const { busy, change } = useMemoryChange();
  const answer = (action: "keep" | "dismiss") => {
    haptic("light");
    void change({ action, id: rule.id, seen: rule.seq });
  };
  return (
    <div className="flex items-center gap-2">
      <Button style={dotButtonStyle(director?.accent)} data-testid="rule-keep" disabled={busy} onClick={() => answer("keep")} className="flex-1">Remember</Button>
      <Button data-testid="rule-edit" disabled={busy} onClick={onEdit}>Change</Button>
      <Button variant="ghost" data-testid="rule-dismiss" disabled={busy} onClick={() => answer("dismiss")}>No</Button>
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
  const failed = part.state === "error";
  // Only the change this card is about can be taken back from it.
  const newest = rule !== undefined && rule.seq === Number(said?.[2]);

  const [Icon, label] = failed
    ? [BookmarkXIcon, "Nothing was saved"]
    : !rule
      ? [BookmarkIcon, live && !part.output ? "Remembering" : "Rule"]
      : ({
          active: [BookmarkCheckIcon, "Remembered, for every conversation"],
          suggested: [BookmarkIcon, "Should I remember this?"],
          dismissed: [BookmarkXIcon, "Not remembered"],
          removed: [BookmarkXIcon, "Forgotten"],
        } as const)[rule.state];
  const over = rule?.state === "dismissed" || rule?.state === "removed";
  return (
    <section
      data-testid="director-memory-card"
      data-state={failed ? "error" : rule?.state}
      aria-label={label}
      className={cn("my-2 flex min-w-0 flex-col gap-2 rounded-xl bg-surface-1 px-3.5 py-3 ring-1 ring-inset", failed ? "ring-danger/40" : "ring-border-subtle")}
    >
      <p className={cn("flex items-center gap-1.5 text-meta font-medium", failed ? "text-danger" : "text-muted-foreground")}>
        <Icon aria-hidden className="size-4" strokeWidth={1.9} />
        {label}
      </p>
      {text ? <p className={cn("break-words text-ui text-foreground", over && "text-muted-foreground line-through")}>{text}</p> : null}
      {rule && !over ? <RuleGrounds rule={rule} /> : null}
      {rule?.state === "suggested" ? <SuggestionActions rule={rule} onEdit={() => setEditing(true)} /> : null}
      {rule && rule.state !== "suggested" ? (
        <div className="-mb-1 -ml-3 flex">
          {newest ? (
            <Button
              variant="ghost"
              size="sm"
              data-testid="rule-undo"
              disabled={busy}
              onClick={() => { haptic("light"); void change(undoChange(memory.data, rule)); }}
            >
              Undo
            </Button>
          ) : null}
          {rule.state === "active" ? <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>Edit</Button> : null}
        </div>
      ) : null}
      {editing && rule ? <RuleSheet rule={rule} memory={memory.data} onClose={() => setEditing(false)} /> : null}
    </section>
  );
}
