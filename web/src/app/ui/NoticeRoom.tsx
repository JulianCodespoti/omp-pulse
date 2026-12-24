import type { JSX } from "react";

/**
 * Keeps what a surface has at its top clear of the notices, which float at one
 * fixed place (Notices.tsx) over whatever is open. `below` is where this
 * element starts, as a CSS length from the top of the window: it fills what a
 * notice takes from there on, and nothing when there is none.
 *
 * WHY: only the chat has scrolling text there. In the workspace a notice lay
 * over the terminal's Run button for as long as it lasted, and a tap on Run
 * dismissed it. Under a pinned header it stands before the content; in a list
 * it is the first thing inside the scroller, so that a list that is scrolled
 * away from its top stays where the reader left it.
 */
export function NoticeRoom({ below }: { below: string }): JSX.Element {
  return (
    <div
      aria-hidden
      className="shrink-0 transition-[height] duration-[160ms] ease-[var(--ease-smooth)] motion-reduce:transition-none"
      style={{ height: `max(0px, calc(var(--notice-bottom, 0px) - ${below}))` }}
    />
  );
}
