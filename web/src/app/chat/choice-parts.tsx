import type { JSX } from "react";
import { CheckIcon } from "lucide-react";

import { cn } from "@/lib/utils";

import { NoticeDetails } from "../ui/Notice";

// A choice is a list row (`Row` is a button and cannot be a radio): text on the
// sheet, hairlines between, the press fill reaching both edges. Put the rows in
// `choiceList`.
export const rowClass =
  "pressable -mx-4 flex min-h-12 w-[calc(100%+2rem)] items-center gap-3 px-4 py-3 text-left text-ui text-foreground outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-60";
export const choiceList = "flex flex-col divide-y divide-hairline";

/** Radio (one) or checkbox (many) indicator; filled when chosen. */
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
    <div className="pl-8" data-testid="extension-option-preview">
      <NoticeDetails summary="Preview"><pre className="max-h-[50dvh] overflow-auto whitespace-pre-wrap">{preview}</pre></NoticeDetails>
    </div>
  ) : null;
}
