import type { JSX } from "react";
import { cn } from "@/lib/utils";

/** The heartbeat of the app's icon, as `public/icon.svg` draws it. */
const LINE = "M96 268H171L199 196L241 320L279 246L300 268H416";

/**
 * Director's mark, sized and coloured by its class like the line icons beside
 * it. While Director works, one beat runs along the line.
 */
export function DirectorMark({ working = false, className }: { working?: boolean; className?: string }): JSX.Element {
  return (
    <svg
      aria-hidden
      data-testid="director-mark"
      data-working={working ? "true" : undefined}
      viewBox="80 180 357 156"
      fill="none"
      stroke="currentColor"
      strokeWidth={22}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0", className)}
    >
      <path d={LINE} className={working ? "motion-safe:opacity-30" : undefined} />
      {working ? <path d={LINE} pathLength={100} className="director-beat" /> : null}
      <circle cx="416" cy="268" r="21" fill="currentColor" stroke="none" />
    </svg>
  );
}
