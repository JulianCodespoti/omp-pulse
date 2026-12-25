import { CircleAlertIcon, GlassesIcon, OctagonAlertIcon, type LucideIcon } from "lucide-react";

import type { UiAdvisorNote } from "@/domain/messages";
import { cn } from "@/lib/utils";

import { LinkedText } from "../ui/LinkedText";

const SEVERITY: Record<NonNullable<UiAdvisorNote["severity"]>, { label: string; icon: LucideIcon; tone: string }> = {
  nit: { label: "Minor", icon: GlassesIcon, tone: "text-muted-foreground" },
  concern: { label: "Concern", icon: CircleAlertIcon, tone: "text-warning" },
  blocker: { label: "Blocker", icon: OctagonAlertIcon, tone: "text-danger" },
};

/** A reviewer's notes, named and graded so a blocker never reads as the agent talking. */
export function AdvisorNotes({ notes }: { notes: readonly UiAdvisorNote[] }) {
  return (
    <ul aria-label="Advisor notes" className="not-prose m-0 flex list-none flex-col overflow-hidden rounded-xl bg-card p-0">
      {notes.map((note, index) => {
        const grade = note.severity ? SEVERITY[note.severity] : null;
        const Icon = grade?.icon ?? GlassesIcon;
        return (
          <li key={index} data-testid="advisor-note" data-severity={note.severity ?? undefined}
            className="flex min-w-0 items-start gap-3 px-4 py-2 text-meta">
            <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", grade?.tone ?? "text-muted-foreground")} />
            <div className="min-w-0 grow">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-foreground">{note.advisor ? `Advisor ${note.advisor}` : "Advisor"}</span>
                {grade ? <span className={grade.tone}>{grade.label}</span> : null}
              </div>
              <p className="m-0 whitespace-pre-wrap break-words text-foreground [overflow-wrap:anywhere]"><LinkedText text={note.note} /></p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
