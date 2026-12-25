import type { JSX } from "react";
import { CheckIcon } from "lucide-react";

import { cn } from "@/lib/utils";

import { NoticeDetails } from "../ui/Notice";

// Each answer is a pill of its own, one under the other in `choiceList`; the
// chosen one is lighter.
export const rowClass =
  "pressable flex min-h-[52px] w-full items-center gap-3.5 rounded-xl bg-card px-4 py-3 text-left text-row text-foreground outline-none transition-colors aria-checked:bg-foreground/20 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 motion-reduce:transition-none";
export const choiceList = "flex flex-col gap-2";

/** Radio (one) or checkbox (many) indicator, for a choice that a second tap sends; filled when chosen. */
export function ChoiceMark({ multi, checked }: { multi: boolean; checked: boolean }): JSX.Element {
  return (
    <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
      <span
        className={cn(
          "flex size-5 items-center justify-center border-[1.5px] transition-colors",
          multi ? "rounded-[0.25rem]" : "rounded-full",
          checked ? "border-primary bg-primary text-primary-foreground" : "border-tertiary",
        )}
      >
        {checked ? <CheckIcon className="size-3" strokeWidth={3} /> : null}
      </span>
    </span>
  );
}

/** A separate disclosure, never nested in a choice or submission control. */
export function OptionPreview({ preview }: { preview?: string }): JSX.Element | null {
  return preview ? (
    <div className="pl-4" data-testid="extension-option-preview">
      <NoticeDetails summary="Preview"><pre className="max-h-[50dvh] overflow-auto whitespace-pre-wrap">{preview}</pre></NoticeDetails>
    </div>
  ) : null;
}
