import type { LucideIcon } from "lucide-react";
import type { ComponentProps, JSX, ReactNode } from "react";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/**
 * The whole screen for one thing that is looked at: a picture, two of them, a
 * model, a running page. Black to every edge in either theme, like the
 * platform's photo viewer, with bare white glyphs around it. Controls are a
 * {@link StageBar} of {@link StageAction}s, never a toolbar with words.
 */
export function Stage({ open, onOpenChange, title, className, children, ...popup }: Omit<ComponentProps<typeof DialogContent>, "title"> & {
  open: boolean;
  /** Back, Escape and a closing gesture arrive here; a viewer that is in the middle of something may take one step back instead. */
  onOpenChange: (open: boolean) => void;
  /** For a screen reader; nothing is written on the stage. */
  title: string;
}): JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        // A sideways swipe belongs to what is shown, and opened the chat list beneath it.
        data-swipe-ignore=""
        className={cn("flex h-dvh w-screen max-w-none flex-col gap-0 rounded-none bg-black p-0 text-white ring-0 shadow-none sm:max-w-none", className)}
        {...popup}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  );
}

const BAR = {
  // Over the thing, on a soft scrim. What lies between the glyphs still takes touches.
  top: "pointer-events-none absolute inset-x-0 top-0 justify-between bg-linear-to-b from-black/60 to-transparent pb-6 pt-[max(0.25rem,env(safe-area-inset-top))]",
  // A strip of its own, for a thing whose every edge is in use: a page has its own header and its own tab bar.
  bottom: "shrink-0 justify-between bg-black pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]",
} as const;

/** One row of controls: the way out leads, what can be done trails. */
export function StageBar({ edge = "top", className, ...props }: ComponentProps<"div"> & { edge?: keyof typeof BAR }): JSX.Element {
  return <div className={cn("flex items-center px-1", BAR[edge], className)} {...props} />;
}

/** The look of every glyph on a stage: nothing around it, 44px to hit. Also for the one that has to be a link. */
export const STAGE_ACTION = "pressable pointer-events-auto flex h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-full px-2 text-ui text-white tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:opacity-50";

export function StageAction({ Icon, label, on = false, className, children, ...props }: Omit<ComponentProps<"button">, "aria-label"> & {
  Icon: LucideIcon;
  /** What the glyph does, in words: for a screen reader. */
  label: string;
  /** A mode that is running: the glyph stands on a light disc. */
  on?: boolean;
  /** A count beside the glyph. */
  children?: ReactNode;
}): JSX.Element {
  return (
    <button type="button" aria-label={label} className={cn(STAGE_ACTION, on && "bg-white text-black", className)} {...props}>
      <Icon aria-hidden className="size-5.5" strokeWidth={1.75} />
      {children}
    </button>
  );
}
