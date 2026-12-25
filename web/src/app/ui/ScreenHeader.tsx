import type { JSX, ReactNode } from "react";
import { ArrowLeftIcon } from "lucide-react";

import { Button } from "@/components/ui/button";

/** Where a pushed screen's content starts: its row of 40px buttons, or 48px where there is no status bar to clear. */
export const SCREEN_HEADER_HEIGHT = "max(3rem, calc(env(safe-area-inset-top) + 2.5rem))";

/**
 * The one header for a pushed full screen (Settings and its pages, New
 * session), after ChatGPT's: a round back button, and the title in the middle.
 */
export function ScreenHeader({
  title,
  onBack,
  backLabel = "Back",
  trailing,
}: {
  title: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  trailing?: ReactNode;
}): JSX.Element {
  return (
    <header className="grid min-h-12 shrink-0 grid-cols-[minmax(40px,1fr)_minmax(0,auto)_minmax(40px,1fr)] items-center gap-2 px-4 pt-[env(safe-area-inset-top)]">
      {onBack ? (
        <Button variant="ghost" size="icon" className="bg-card" aria-label={backLabel} onClick={onBack}>
          <ArrowLeftIcon className="size-5" strokeWidth={1.75} />
        </Button>
      ) : <span aria-hidden />}
      <h1 className="min-w-0 truncate text-center text-title font-semibold">{title}</h1>
      <div className="flex min-w-0 items-center justify-end gap-2">{trailing}</div>
    </header>
  );
}
