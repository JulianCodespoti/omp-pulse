import type { LucideIcon } from "lucide-react";
import type { ComponentProps, JSX } from "react";

import { cn } from "@/lib/utils";

export type IconActionProps = Omit<ComponentProps<"button">, "children" | "aria-label" | "title"> & {
  Icon: LucideIcon;
  /** What the picture does, in words: for a screen reader and a resting pointer. */
  label: string;
  /** accent: the one the reader most likely wants. */
  tone?: "accent" | "quiet";
};

/** An action that is only its picture: 32px to look at, 44px to hit, so neighbours stand 12px apart. */
export function IconAction({ Icon, label, tone = "quiet", className, ...props }: IconActionProps): JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-full outline-none transition-colors duration-[var(--dur-fast)]",
        "after:absolute after:inset-[calc((100%-44px)/2)] after:content-[''] active:bg-foreground/10 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        tone === "accent" ? "text-primary-text" : "text-tertiary",
        className,
      )}
      {...props}
    >
      <Icon aria-hidden className="size-[18px]" strokeWidth={tone === "accent" ? 2.25 : 1.75} />
    </button>
  );
}
