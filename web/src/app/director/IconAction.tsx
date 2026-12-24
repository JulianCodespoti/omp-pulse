import type { LucideIcon } from "lucide-react";
import type { ComponentProps, JSX } from "react";

import { cn } from "@/lib/utils";
import { useDirector } from "./DirectorScope";
import { dotInkStyle } from "./director-state";

/**
 * An action that is only its picture: 32px to look at, 44px to hit, so
 * neighbours stand 12px apart. `label` says in words what the picture does, for
 * a screen reader and a resting pointer.
 */
export function IconAction({ Icon, label, tone = "quiet", className, ...props }: Omit<ComponentProps<"button">, "children" | "aria-label" | "title"> & {
  Icon: LucideIcon;
  label: string;
  /** accent: the one the reader most likely wants, in Director's colour. */
  tone?: "accent" | "quiet";
}): JSX.Element {
  const director = useDirector();
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-full text-tertiary outline-none transition-colors duration-[var(--dur-fast)]",
        "after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-2 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        className,
      )}
      style={tone === "accent" ? dotInkStyle(director?.accent) : undefined}
      {...props}
    >
      <Icon aria-hidden className="size-[17px]" strokeWidth={tone === "accent" ? 2.25 : 1.75} />
    </button>
  );
}
