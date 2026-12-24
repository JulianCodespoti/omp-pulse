import type { ComponentProps, JSX } from "react";

import { cn } from "@/lib/utils";
import { useDirector } from "./DirectorScope";
import { dotInkStyle } from "./director-state";

/**
 * An action that is only its word: what Director offers about a rule or a draft
 * sits beside text and must not outweigh it. Small to look at, 44px to hit.
 * Neighbours stand 20px apart, so that no two hit areas overlap.
 */
export function TextAction({ tone = "quiet", className, style, ...props }: ComponentProps<"button"> & {
  /** accent: the one the reader most likely wants, in Director's colour. */
  tone?: "accent" | "quiet" | "danger";
}): JSX.Element {
  const director = useDirector();
  return (
    <button
      type="button"
      className={cn(
        "relative inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-sm text-[13px] font-medium leading-5 outline-none transition-opacity duration-[var(--dur-fast)]",
        "after:absolute after:-inset-x-2.5 after:-inset-y-2 after:content-[''] active:opacity-60 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        tone === "danger" ? "text-danger" : "text-muted-foreground",
        className,
      )}
      style={tone === "accent" ? { ...dotInkStyle(director?.accent), ...style } : style}
      {...props}
    />
  );
}
