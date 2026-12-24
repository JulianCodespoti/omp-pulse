import type { JSX, ReactNode } from "react";
import { ArrowLeftIcon } from "lucide-react";

import { Button } from "@/components/ui/button";

/** Where a pushed screen's content starts: its row of 40px buttons, or 48px where there is no status bar to clear. */
export const SCREEN_HEADER_HEIGHT = "max(3rem, calc(env(safe-area-inset-top) + 2.5rem))";

/**
 * The one header for a pushed full screen (Settings and its pages, New
 * session): a 44px back button whose 20px arrow sits on the 16px gutter, then
 * the title. 56px tall below the status bar. One icon, one padding, so every
 * pushed screen's title starts at the same x.
 */
export function ScreenHeader({
  title,
  onBack,
  backLabel = "Back",
  trailing,
}: {
  title: ReactNode;
  onBack: () => void;
  backLabel?: string;
  trailing?: ReactNode;
}): JSX.Element {
  return (
    <header className="flex min-h-12 shrink-0 items-center gap-1 px-1.5 pt-[env(safe-area-inset-top)]">
      <Button variant="ghost" size="icon" aria-label={backLabel} onClick={onBack}>
        <ArrowLeftIcon className="size-[18px]" />
      </Button>
      <h1 className="min-w-0 flex-1 truncate text-title font-semibold">{title}</h1>
      {trailing}
    </header>
  );
}
