import type { JSX } from "react";
import { CheckIcon } from "lucide-react";

import { cn } from "@/lib/utils";

/** Text field inside a question sheet. */
export const fieldClass =
  "rounded-lg border-0 bg-surface-2 px-4 text-body shadow-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40";

// Option cards: a separate decision, so a tinted 56dp card per choice with a
// 24px indicator; the chosen one gains a primary ring.
export const rowClass =
  "pressable flex min-h-14 w-full items-center gap-4 rounded-xl bg-surface-2 px-4 py-3 text-left text-body text-foreground transition-colors active:bg-surface-3 aria-checked:bg-surface-3 aria-checked:ring-1 aria-checked:ring-primary/60 outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 motion-reduce:transition-none";

/** Radio (one) or checkbox (many) indicator; filled when chosen. */
export function ChoiceMark({ multi, checked }: { multi: boolean; checked: boolean }): JSX.Element {
  return (
    <span aria-hidden className="flex size-6 shrink-0 items-center justify-center">
      <span
        className={cn(
          "flex size-5 items-center justify-center border-2 transition-colors",
          multi ? "rounded-[0.25rem]" : "rounded-full",
          checked ? "border-primary" : "border-muted-foreground/60",
          checked && multi && "bg-primary text-primary-foreground",
        )}
      >
        {checked ? (multi ? <CheckIcon className="size-3.5" strokeWidth={3} /> : <span className="size-2.5 rounded-full bg-primary" />) : null}
      </span>
    </span>
  );
}

/** A separate disclosure, never nested in a choice or submission control. */
export function OptionPreview({ preview }: { preview?: string }): JSX.Element | null {
  return preview ? (
    <details className="pb-2 pl-10" data-testid="extension-option-preview">
      <summary className="min-h-12 cursor-pointer py-3 text-meta font-medium text-primary-text">Inspect preview</summary>
      <pre className="max-h-[50dvh] overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 text-meta break-words [overflow-wrap:anywhere]">{preview}</pre>
    </details>
  ) : null;
}
