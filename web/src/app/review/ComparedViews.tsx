import { useEffect, useState, type JSX } from "react";

import { CompareViewer } from "@/app/parts/CompareViewer";
import { STAGE_ACTION } from "@/app/ui/Stage";
import type { ComparedView } from "./use-page-comments";

/** The views of a page that were commented on, one at a time, as they were and as they are. */
export function ComparedViews({ views, open, onOpenChange }: {
  views: readonly ComparedView[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const [at, setAt] = useState(0);
  const { before, after } = views[at]!;
  const [shown, setShown] = useState<{ before: string; after: string } | null>(null);
  useEffect(() => {
    const made = { before: URL.createObjectURL(before), after: URL.createObjectURL(after) };
    setShown(made);
    return () => {
      URL.revokeObjectURL(made.before);
      URL.revokeObjectURL(made.after);
    };
  }, [before, after]);
  return (
    <CompareViewer
      before={{ src: shown?.before ?? null }}
      after={{ src: shown?.after ?? null }}
      open={open}
      onOpenChange={onOpenChange}
      actions={views.length > 1 ? (
        <button type="button" className={STAGE_ACTION} aria-label="Next view" data-testid="compare-next" onClick={() => setAt((at + 1) % views.length)}>
          {at + 1} of {views.length}
        </button>
      ) : null}
    />
  );
}
